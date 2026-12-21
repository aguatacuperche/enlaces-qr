/**
 * Envío de correo por SMTP (por ejemplo, el de Google Workspace con una contraseña de aplicación).
 * Sin SMTP_USUARIO y SMTP_CONTRASENA no se envía nada. Con CORREO_A_CARPETA (desarrollo y pruebas), los correos se
 * guardan como ficheros .eml y .html en esa carpeta en vez de enviarse.
 */
import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';

export type Correo = {
  para: string; asunto: string; texto: string; html: string;
  adjuntos?: { nombre: string; contenido: Buffer; cid: string; tipo: string }[];
};
/**
 * `enviar` falla con `NoSalio` cuando es seguro que el correo no ha salido, y entonces se puede repetir. Cualquier otro
 * fallo deja la duda (la conexión se cortó con el mensaje ya entregado al servidor, por ejemplo): quien envía no lo
 * repite, porque pudo haber llegado.
 */
export type Cartero = { remitente: string; enviar(c: Correo): Promise<void>; descripcion: string };

export class NoSalio extends Error {
  constructor(causa: unknown) {
    super(causa instanceof Error ? causa.message : String(causa), { cause: causa });
    this.name = 'NoSalio';
  }
}

/** Fallos de nodemailer anteriores al mensaje: la cuenta, el sobre, el nombre del servidor o el cifrado. */
const ANTES_DEL_MENSAJE = new Set(['EAUTH', 'ENOAUTH', 'EENVELOPE', 'EDNS', 'ETLS', 'EREQUIRETLS', 'ECONFIG']);

/**
 * El servidor rechazó el correo con una respuesta SMTP (4xx o 5xx) o el fallo fue antes de entregarle el mensaje.
 * Un corte o un tiempo agotado sin respuesta puede llegar con el mensaje ya entregado: eso no es seguro.
 */
export function seguroQueNoSalio(e: unknown): boolean {
  const { code, responseCode } = (e ?? {}) as { code?: unknown; responseCode?: unknown };
  return (typeof responseCode === 'number' && responseCode >= 400) || (typeof code === 'string' && ANTES_DEL_MENSAJE.has(code));
}

export function crearCartero(entorno: NodeJS.ProcessEnv = process.env, nombreRemitente = 'Enlaces'): Cartero | null {
  const carpeta = entorno.CORREO_A_CARPETA;
  const usuario = entorno.SMTP_USUARIO, contrasena = entorno.SMTP_CONTRASENA;
  const remitente = entorno.CORREO_REMITENTE || (usuario ? `${nombreRemitente} <${usuario}>` : `${nombreRemitente} <sin-remitente@localhost>`);
  const comun = (c: Correo) => ({
    from: remitente, to: c.para, subject: c.asunto, text: c.texto, html: c.html,
    attachments: c.adjuntos?.map(a => ({ filename: a.nombre, content: a.contenido, cid: a.cid, contentType: a.tipo })),
  });
  if (carpeta) {
    fs.mkdirSync(carpeta, { recursive: true });
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
    return {
      remitente, descripcion: `guardar en ${carpeta}`,
      async enviar(c) {
        const r = await t.sendMail(comun(c)) as { message: Buffer };
        const base = path.join(carpeta, `${Date.now()}-${c.para.replace(/[^\w.@-]+/g, '_')}`);
        fs.writeFileSync(base + '.eml', r.message);
        fs.writeFileSync(base + '.html', c.html);
      },
    };
  }
  if (!usuario || !contrasena) return null;
  // 587 con STARTTLS por defecto: hay proveedores (Hetzner, por ejemplo) que bloquean la salida al 465 y al 25.
  // En cualquier caso, la conexión va siempre cifrada.
  // parseInt: si alguien deja un comentario detrás del número en el .env, vale el número.
  const puerto = Number.parseInt(entorno.SMTP_PUERTO || '587', 10) || 587;
  const t = nodemailer.createTransport({
    host: entorno.SMTP_HOST || 'smtp.gmail.com', port: puerto, secure: puerto === 465, requireTLS: puerto !== 465,
    auth: { user: usuario, pass: contrasena },
  });
  return {
    remitente, descripcion: `SMTP ${entorno.SMTP_HOST || 'smtp.gmail.com'} como ${usuario}`,
    async enviar(c) {
      // Primero se entra sin enviar nada: si el servidor no contesta o no admite la cuenta, se sabe que no ha salido.
      try { await t.verify(); } catch (e) { throw new NoSalio(e); }
      try { await t.sendMail(comun(c)); } catch (e) { throw seguroQueNoSalio(e) ? new NoSalio(e) : e; }
    },
  };
}
