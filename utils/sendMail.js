const nodemailer = require('nodemailer');

module.exports = async function sendEmail(to, subject, text, html) {
  const user = process.env.SMTP_USER || process.env.EMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.EMAIL_PASS;
  if (!user || !pass) throw new Error("Correo de Rosario Market sin configurar");
  const port = Number(process.env.SMTP_PORT || 465);
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com", port, secure: port === 465,
    requireTLS: true, auth: { user, pass }
  });
  return transport.sendMail({ from: { name: "Rosario Market", address: user }, to, subject, text, html });
};
