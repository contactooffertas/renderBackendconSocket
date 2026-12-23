// socket/index.js
const { client, take } = require('../trafficGuard');
const { Server } = require("socket.io");
const jwt        = require("jsonwebtoken");
const User       = require("../models/userModel");
const { Conversation } = require("../models/chatModel");

/**
 * initSocket(httpServer)
 * Llamar desde server.js después de crear el servidor HTTP.
 * Devuelve la instancia `io` — pasarla a Express con app.set('io', io).
 */
function initSocket(httpServer) {
  const io = new Server(httpServer, {
    maxHttpBufferSize: 65536,
    connectTimeout: 15000,
    allowRequest(req, done) {
      done(null, take('handshake:' + client(req), 90, 120));
    },
    cors: {
      origin: [
        "https://rosariomarket.com.ar",
        "https://www.rosariomarket.com.ar",
        "https://ofertas-lime-ten.vercel.app",
        "http://localhost:3000",
      ],
      methods:     ["GET", "POST"],
      credentials: true,
    },
  });

  /* ── Middleware de autenticación JWT ──────────────────────────────────── */
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (typeof token !== 'string' || !token || token.length > 8192) return next(new Error("No token provided"));

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.userId = decoded.id || decoded._id || decoded.userId;

      if (!socket.userId) return next(new Error("Invalid token payload"));

      if (!take('connect:' + socket.userId, 15, 30)) return next(new Error('Retry later'));
      try {
        const user      = await User.findById(socket.userId).select("role name").lean();
        socket.role     = user?.role  || "user";
        socket.userName = user?.name  || socket.userId;
      } catch {
        socket.role     = "user";
        socket.userName = socket.userId;
      }

      next();
    } catch {
      next(new Error("Invalid token"));
    }
  });

  /* ── Conexión ─────────────────────────────────────────────────────────── */
  io.on("connection", (socket) => {
    const uid = socket.userId?.toString();

    socket.use(([event, data], next) => {
      if (!take('events:' + uid, 100, 600)) return socket.disconnect(true);
      if (['join_conv','sync_conversation','typing','stop_typing','read_messages'].includes(event)) {
        if (typeof data?.conversationId !== 'string' || !/^[a-f\d]{24}$/i.test(data.conversationId)) return;
        if (event === 'sync_conversation' && data.reason !== undefined &&
            (typeof data.reason !== 'string' || data.reason.length > 100)) return;
        if (['join_conv','sync_conversation'].includes(event) && !take('db:' + uid, 50, 120)) return;
      }
      if (event === 'join_user_room' && typeof data !== 'string' && typeof data?.userId !== 'string') return;
      next();
    });

    // ── Salas privadas del usuario — unirse SIEMPRE al conectar ──────────
    // El chatController emite a user_${pid}, por eso ambos formatos son necesarios
    socket.join(`user_${uid}`);
    socket.join(`user:${uid}`);

    if (socket.role === "admin") {
      socket.join("admins");
      console.log(`[WS] Admin conectado: ${socket.userName}`);
    } else {
      console.log(`[WS] Usuario conectado: ${uid} (${socket.role})`);
    }

    /* ── Registro explícito de salas desde el cliente ─────────────────────
       FIX: el frontend envía { userId } como objeto, hay que desestructurar */
    socket.on("join_user_room", (payload) => {
      // Soporta tanto join_user_room("abc123") como join_user_room({ userId: "abc123" })
      const targetId = (typeof payload === "object" ? payload?.userId : payload)?.toString();
      if (targetId && targetId === uid) {
        socket.join(`user_${targetId}`);
        socket.join(`user:${targetId}`);
        console.log(`[WS] join_user_room OK: user_${targetId}`);
      } else {
        console.warn(`[WS] join_user_room rechazado: uid=${uid}`);
      }
    });

    socket.on("join_admin_room", () => {
      if (socket.role === "admin") socket.join("admins");
    });

    /* ════════════════════════════════════════════════════════════════════
       CHAT
    ════════════════════════════════════════════════════════════════════ */

    // Unirse a la sala de una conversación específica
    // El chatController emite a user_${pid} (sala personal), no a conv_${id},
    // pero join_conv sirve para typing/stop_typing y read_messages que sí usan conv_${id}
    socket.on("join_conv", async ({ conversationId }) => {
      if (conversationId && await Conversation.exists({ _id: conversationId, participants: uid }).catch(() => null)) {
        socket.join(`conv_${conversationId}`);
        console.log(`[WS] ${uid} joined conv_${conversationId}`);
      }
    });

    // Puente seguro Vercel → Socket: después de una mutación REST el cliente
    // avisa a Render. Render verifica la membresía y ordena sincronizar a ambos.
    socket.on("sync_conversation", async ({ conversationId, reason = "update" } = {}) => {
      if (!conversationId) return;
      try {
        const conv = await Conversation.findOne({ _id: conversationId, participants: uid })
          .select("participants").lean();
        if (!conv) return;
        conv.participants.forEach(pid => {
          io.to(`user_${pid.toString()}`).emit("conversation_sync", {
            conversationId: conversationId.toString(),
            reason,
            actorId: uid,
          });
        });
      } catch (error) {
        console.warn(`[WS] sync_conversation rechazado: ${error.message}`);
      }
    });

    // FIX: antes esto era socket.broadcast.emit(...) — se mandaba a TODOS los
    // sockets conectados al server, no solo a los que están en esa conversación.
    // Lo acotamos a la sala conv_${conversationId} (misma sala que typing/stop_typing),
    // así el "visto"/doble tilde llega en tiempo real solo a quien corresponde.
    socket.on("read_messages", ({ conversationId }) => {
      if (!conversationId) return;
      socket.to(`conv_${conversationId}`).emit("messages_read", { conversationId });
    });

    socket.on("typing", ({ conversationId }) => {
      socket.broadcast
        .to(`conv_${conversationId}`)
        .emit("typing", { userId: uid, conversationId });
    });

    socket.on("stop_typing", ({ conversationId }) => {
      socket.broadcast
        .to(`conv_${conversationId}`)
        .emit("stop_typing", { userId: uid, conversationId });
    });

    /* ════════════════════════════════════════════════════════════════════
       DESCONEXIÓN
    ════════════════════════════════════════════════════════════════════ */
    socket.on("disconnect", () => {
      console.log(`[WS] Usuario desconectado: ${uid}`);
    });
  });

  /* ── Helpers para usar desde controllers ─────────────────────────────── */

  /**
   * Emite a un usuario específico usando ambos formatos de sala.
   */
  io.emitToUser = (userId, event, data) => {
    io.to(`user_${userId.toString()}`).emit(event, data);
    io.to(`user:${userId.toString()}`).emit(event, data);
  };

  /**
   * Emite a todos los admins conectados.
   */
  io.emitToAdmins = (event, data) => {
    io.to("admins").emit(event, data);
  };

  return io;
}

module.exports = { initSocket };
