/**
 * Cuándo es seguro que un correo no ha salido, contra un servidor SMTP de mentira en esta misma máquina: solo lo que
 * es seguro se puede repetir.
 */
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it } from 'vitest';
import { crearCartero, NoSalio, seguroQueNoSalio } from '../src/correo.ts';

let servidor: Server | undefined;
afterEach(async () => {
  await new Promise(ok => servidor ? servidor.close(ok) : ok(null));
  servidor = undefined;
});

/** Sigue la conversación SMTP hasta tener el mensaje entero y entonces hace lo que diga `alFinal`. */
async function servidorSmtp(alFinal: (s: Socket) => void, saludo = '220 prueba ESMTP'): Promise<number> {
  servidor = net.createServer(s => {
    let enDatos = false, resto = '';
    s.on('error', () => { /* el cliente cierra a su manera */ });
    s.write(`${saludo}\r\n`);
    if (!saludo.startsWith('220')) return void s.end();
    s.on('data', trozo => {
      resto += trozo.toString('latin1');
      for (;;) {
        if (enDatos) {
          if (!resto.endsWith('\r\n.\r\n')) return;
          enDatos = false; resto = '';
          return alFinal(s);
        }
        const fin = resto.indexOf('\r\n');
        if (fin < 0) return;
        const orden = resto.slice(0, fin).toUpperCase();
        resto = resto.slice(fin + 2);
        if (orden.startsWith('DATA')) { enDatos = true; s.write('354 adelante\r\n'); }
        else if (orden.startsWith('QUIT')) { s.write('221 hasta luego\r\n'); s.end(); }
        else if (orden.startsWith('STARTTLS')) s.write('502 5.5.1 Sin cifrado\r\n');
        else s.write('250 vale\r\n');
      }
    });
  });
  await new Promise<void>(ok => servidor!.listen(0, '127.0.0.1', ok));
  return (servidor.address() as AddressInfo).port;
}

/** El fallo con que nodemailer acaba el envío (o nada, si lo da por enviado). */
async function falloAlEnviar(puerto: number): Promise<unknown> {
  const t = nodemailer.createTransport({ host: '127.0.0.1', port: puerto, secure: false, ignoreTLS: true, connectionTimeout: 5000 });
  try {
    await t.sendMail({ from: 'enlaces@colegio.example', to: 'luis.gomez@colegio.example', subject: 'Prueba', text: 'Hola.' });
    return null;
  } catch (e) {
    return e;
  }
}

describe('si un correo ha salido o no', () => {

  it('aceptado por el servidor, no hay fallo', async () => {
    expect(await falloAlEnviar(await servidorSmtp(s => s.write('250 recibido\r\n')))).toBeNull();
  });

  it('rechazado al saludar o al acabar el mensaje, seguro que no ha salido', async () => {
    const ocupado = await falloAlEnviar(await servidorSmtp(() => {}, '421 4.7.0 Vuelve luego'));
    expect(ocupado).toBeInstanceOf(Error);
    expect(seguroQueNoSalio(ocupado)).toBe(true);
    await new Promise(ok => servidor!.close(ok));
    const rechazado = await falloAlEnviar(await servidorSmtp(s => s.write('550 5.7.1 No se admite\r\n')));
    expect(rechazado).toBeInstanceOf(Error);
    expect(seguroQueNoSalio(rechazado)).toBe(true);
  });

  it('si la conexión se corta con el mensaje ya entregado, no se sabe', async () => {
    const cortado = await falloAlEnviar(await servidorSmtp(s => s.destroy()));
    expect(cortado).toBeInstanceOf(Error);
    expect(seguroQueNoSalio(cortado)).toBe(false);
  });

  it('una respuesta que no se conoce tampoco es seguro', () => {
    expect(seguroQueNoSalio(new Error('relay'))).toBe(false);
    expect(seguroQueNoSalio(Object.assign(new Error('Message failed: 354 sigue'), { code: 'EMESSAGE', responseCode: 354 }))).toBe(false);
    expect(seguroQueNoSalio(undefined)).toBe(false);
  });

  it('el cartero entra antes de enviar: sin servidor de correo, seguro que no ha salido', async () => {
    // Un puerto donde ya no escucha nadie.
    const puerto = await servidorSmtp(() => {});
    await new Promise(ok => servidor!.close(ok));
    servidor = undefined;
    const cartero = crearCartero({ SMTP_USUARIO: 'enlaces@colegio.example', SMTP_CONTRASENA: 'x', SMTP_HOST: '127.0.0.1', SMTP_PUERTO: String(puerto) })!;
    await expect(cartero.enviar({ para: 'luis.gomez@colegio.example', asunto: 'Prueba', texto: 'Hola.', html: '<p>Hola.</p>' }))
      .rejects.toBeInstanceOf(NoSalio);
  });

  it('y un servidor que no admite la conexión cifrada, también', async () => {
    const puerto = await servidorSmtp(() => {});
    const cartero = crearCartero({ SMTP_USUARIO: 'enlaces@colegio.example', SMTP_CONTRASENA: 'x', SMTP_HOST: '127.0.0.1', SMTP_PUERTO: String(puerto) })!;
    await expect(cartero.enviar({ para: 'luis.gomez@colegio.example', asunto: 'Prueba', texto: 'Hola.', html: '<p>Hola.</p>' }))
      .rejects.toBeInstanceOf(NoSalio);
  });
});
