/**
 * Pruebas de la app de verdad, con su base de datos (una base aparte, que se vacía al empezar).
 * Necesitan PostgreSQL: docker compose -f docker-compose.dev.yml up -d
 */
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PUERTO = 3987;
const BASE = `http://localhost:${PUERTO}`;
process.env.URL_PUBLICA = BASE;
process.env.ENTRADA_DE_PRUEBA = 'si';
process.env.DOMINIO_CORREO = 'colegio.example';
process.env.CORREOS_EXCLUIDOS = '\\d';
process.env.ADMINISTRADORES = 'jefe.estudios@colegio.example';
// La comprobación de destinos se prueba contra un servidor local y sin la ronda periódica.
process.env.COMPROBAR_RED_INTERNA = 'si';
process.env.COMPROBAR_ENLACES = 'no';
// Los correos se guardan en una carpeta en vez de enviarse.
const { mkdtempSync, readdirSync, readFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const CARPETA_CORREO = mkdtempSync(`${tmpdir()}/enlaces-correo-`);
process.env.CORREO_A_CARPETA = CARPETA_CORREO;
process.env.DATABASE_URL = process.env.DATABASE_URL_PRUEBAS ?? 'postgres://enlaces:enlaces@localhost:5433/enlaces_pruebas';

const { conectar, migrar } = await import('../src/db.ts');
const { crearApp } = await import('../src/servidor.ts');
const { recargar, volcarVisitas } = await import('../src/redireccion.ts');
const { enviarInformes, contexto } = await import('../src/informe.ts');
const { crearCartero, NoSalio } = await import('../src/correo.ts');
const { cambiarDueno } = await import('../src/enlaces.ts');

const bd = conectar(process.env.DATABASE_URL);
let servidor: Server;
const ids: Record<string, number> = {};

beforeAll(async () => {
  await bd.query('drop schema public cascade; create schema public');
  await migrar(bd);
  const u = async (correo: string, nombre: string, admin = false) =>
    (await bd.query<{ id: number }>('insert into usuarios (correo, nombre, admin) values ($1, $2, $3) returning id', [correo, nombre, admin])).rows[0].id;
  ids.ana = await u('ana.perez@colegio.example', 'Ana Pérez');
  ids.luis = await u('luis.gomez@colegio.example', 'Luis Gómez', true);
  const e = async (nombre: string, destino: string, extra: { activo?: boolean; caduca?: string; usuario?: number | null } = {}) =>
    (await bd.query<{ id: number }>('insert into enlaces (nombre, destino, titulo, activo, caduca, usuario_id) values ($1, $2, $1, $3, $4, $5) returning id',
      [nombre, destino, extra.activo ?? true, extra.caduca ?? null, extra.usuario === undefined ? ids.ana : extra.usuario])).rows[0].id;
  ids.museo = await e('excursion-museo', 'https://forms.example.com/museo');
  ids.qx7b = await e('Qx7b', 'https://maps.example.com/visita');
  ids.pana = await e('otoño', 'https://drive.example.com/audio');
  ids.info = await e('+DATOS', 'https://drive.example.com/tarifas', { usuario: ids.luis });
  ids.pausa = await e('KXRT', 'https://youtube.example.com/navidad', { activo: false });
  ids.caducado = await e('puertas-abiertas', 'https://colegio.example/pa', { caduca: '2020-01-01' });
  await recargar(bd);
  servidor = crearApp(bd).listen(PUERTO);
});

afterAll(async () => {
  await new Promise(ok => servidor?.close(ok));
  await bd.end();
});

const NAVEGADOR = 'Mozilla/5.0 (pruebas)';

async function pedir(ruta: string, op: { galleta?: string; cuerpo?: Record<string, string | string[]>; agente?: string; metodo?: string; origen?: string | null } = {}) {
  const headers: Record<string, string> = { 'user-agent': op.agente ?? NAVEGADOR };
  if (op.galleta) headers.cookie = op.galleta;
  if (op.cuerpo) headers['content-type'] = 'application/x-www-form-urlencoded';
  if (op.cuerpo && op.origen !== null) headers.origin = op.origen ?? BASE;
  const r = await fetch(BASE + ruta, {
    method: op.metodo ?? (op.cuerpo ? 'POST' : 'GET'), headers, redirect: 'manual',
    body: op.cuerpo ? new URLSearchParams(Object.entries(op.cuerpo).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => [k, x]))) : undefined,
  });
  return { estado: r.status, destino: r.headers.get('location'), tipo: r.headers.get('content-type') ?? '', texto: await r.text(), galleta: r.headers.get('set-cookie')?.split(';')[0] };
}

async function entrarComo(correo: string) {
  const r = await pedir('/entrar/prueba', { cuerpo: { correo } });
  expect(r.estado).toBe(302);
  return r.galleta!;
}

// Las visitas se cuentan en memoria y se guardan cada pocos segundos: antes de mirar, se guardan ya.
const visitas = async (id: number) => {
  await volcarVisitas(bd);
  return (await bd.query<{ n: number }>('select coalesce(sum(total), 0)::int as n from visitas where enlace_id = $1', [id])).rows[0].n;
};

describe('redirección', () => {
  it('lleva al destino sin distinguir mayúsculas', async () => {
    for (const ruta of ['/excursion-museo', '/EXCURSION-MUSEO', '/Excursion-Museo']) {
      const r = await pedir(ruta);
      expect(r.estado).toBe(302);
      expect(r.destino).toBe('https://forms.example.com/museo');
    }
  });

  it('respeta los nombres heredados: mayúsculas mezcladas, ñ y +', async () => {
    expect((await pedir('/Qx7b')).destino).toBe('https://maps.example.com/visita');
    expect((await pedir('/qx7b')).destino).toBe('https://maps.example.com/visita');
    expect((await pedir('/oto%C3%B1o')).destino).toBe('https://drive.example.com/audio');
    expect((await pedir('/oton%CC%83o')).destino).toBe('https://drive.example.com/audio');
    expect((await pedir('/+DATOS')).destino).toBe('https://drive.example.com/tarifas');
    expect((await pedir('/%2BDATOS')).destino).toBe('https://drive.example.com/tarifas');
  });

  it('con un + al final enseña adónde lleva, sin ir ni contar la visita', async () => {
    const antes = await visitas(ids.museo);
    const r = await pedir('/excursion-museo+');
    expect(r.estado).toBe(200);
    expect(r.texto).toContain('Adónde lleva este enlace');
    expect(r.texto).toContain('forms.example.com');
    expect(await visitas(ids.museo)).toBe(antes);
    // Un nombre heredado que empieza por + sigue siendo el suyo; uno en pausa enseña la pausa.
    expect((await pedir('/+DATOS')).destino).toBe('https://drive.example.com/tarifas');
    expect((await pedir('/kxrt+')).texto).toContain('está en pausa');
    expect((await pedir('/no-existe-nada+')).estado).toBe(404);
  });

  it('no sugiere nombres automáticos ni para lo que piden los robots', async () => {
    await bd.query("insert into enlaces (nombre, destino, titulo, usuario_id) values ('MKQT', 'https://docs.example.com/privado', 'Privado', $1)", [ids.ana]);
    await recargar(bd);
    const cerca = await pedir('/MKQA');
    expect(cerca.estado).toBe(404);
    expect(cerca.texto).not.toContain('MKQT');
    expect((await pedir('/excursion-museo.php')).texto).not.toContain('¿Querías decir');
  });

  it('enseña una página amable si no existe, está en pausa o ha caducado', async () => {
    const no = await pedir('/excursion-mueso');
    expect(no.estado).toBe(404);
    expect(no.texto).toContain('Este enlace no existe');
    expect(no.texto).toContain('¿Querías decir');
    expect(no.texto).toContain('/excursion-museo');
    const pausa = await pedir('/kxrt');
    expect(pausa.estado).toBe(404);
    expect(pausa.texto).toContain('está en pausa');
    const caducado = await pedir('/puertas-abiertas');
    expect(caducado.estado).toBe(410);
    expect(caducado.texto).toContain('1 de enero de 2020');
  });

  it('pasa al destino las campañas de la dirección corta si no trae las suyas, y nada más de la consulta', async () => {
    await bd.query(`insert into enlaces (nombre, destino, titulo, usuario_id) values
      ('jornada', 'https://forms.example.com/jornada?d=web#plazas', 'Jornada', $1),
      ('jornada-ig', 'https://forms.example.com/jornada?d=ig&utm_source=instagram#plazas', 'Jornada', $1)`, [ids.ana]);
    await recargar(bd);
    expect((await pedir('/jornada?utm_source=chatgpt.com&utm_medium=ia&otra=1&utm_source_platform=x')).destino)
      .toBe('https://forms.example.com/jornada?d=web&utm_source=chatgpt.com&utm_medium=ia&utm_source_platform=x#plazas');
    expect((await pedir('/Qx7b?utm_campaign=acto-7')).destino).toBe('https://maps.example.com/visita?utm_campaign=acto-7');
    // Las que puso quien hizo el enlace mandan.
    expect((await pedir('/jornada-ig?utm_source=chatgpt.com')).destino).toBe('https://forms.example.com/jornada?d=ig&utm_source=instagram#plazas');
    // Sin campañas, el destino tal cual; repetidas, demasiado largas o con otro nombre, no pasan.
    expect((await pedir('/jornada?otra=1&UTM_SOURCE=x')).destino).toBe('https://forms.example.com/jornada?d=web#plazas');
    expect((await pedir('/jornada?utm_source=a&utm_source=b')).destino).toBe('https://forms.example.com/jornada?d=web#plazas');
    expect((await pedir(`/jornada?utm_term=${'x'.repeat(201)}`)).destino).toBe('https://forms.example.com/jornada?d=web#plazas');
    // Lo que llega va codificado: ni rompe la dirección ni mete cabeceras.
    expect((await pedir('/jornada?utm_campaign=a%20b%26c%0d%0aSet-Cookie:%20x')).destino)
      .toBe('https://forms.example.com/jornada?d=web&utm_campaign=a+b%26c%0D%0ASet-Cookie%3A+x#plazas');
  });

  it('la redirección deja saber al destino de qué web llega la visita; el resto de la app, no', async () => {
    const politica = async (ruta: string) => (await fetch(BASE + ruta, { redirect: 'manual', headers: { 'user-agent': NAVEGADOR } })).headers.get('referrer-policy');
    expect(await politica('/excursion-museo')).toBe('strict-origin-when-cross-origin');
    expect(await politica('/excursion-museo+')).toBe('same-origin');
    expect(await politica('/excursion-mueso')).toBe('same-origin');
    expect(await politica('/entrar')).toBe('same-origin');
  });

  it('cuenta las visitas de personas, no las de robots ni las vistas previas', async () => {
    const antes = await visitas(ids.museo);
    await pedir('/excursion-museo');
    await pedir('/excursion-museo', { agente: 'WhatsApp/2.23' });
    await pedir('/excursion-museo', { agente: 'Googlebot/2.1' });
    await pedir('/excursion-museo', { metodo: 'HEAD' });
    await new Promise(r => setTimeout(r, 200));
    expect(await visitas(ids.museo)).toBe(antes + 1);
  });

  it('sigue dando el QR en /svg/ y /png/ como la app vieja', async () => {
    const svg = await pedir('/svg/excursion-museo');
    expect(svg.tipo).toContain('image/svg+xml');
    expect((await pedir('/png/Excursion-Museo')).tipo).toContain('image/png');
    expect((await pedir('/svg/no-existe')).estado).toBe(404);
  });

  it('en /svg/ y /png/ acepta las opciones del creador por la consulta', async () => {
    const { dibujarQR, proporcion } = await import('../src/qr/dibujo.ts');
    const { leerOpciones } = await import('../src/qr/opciones.ts');
    const { seLee } = await import('../src/qr/exportar.ts');
    const corta = `${BASE}/excursion-museo`;
    const como = (o: Record<string, string>) => dibujarQR(corta, leerOpciones({ marco: 'no', ...o }), 'excursion-museo');

    // Sin consulta, o con valores que no existen, el de siempre: sin marco y con fondo blanco.
    const sin = (await pedir('/svg/excursion-museo')).texto;
    expect(sin).toBe(como({}));
    expect((await pedir('/svg/excursion-museo?color=fucsia&marco=raro&fondo=rosa')).texto).toBe(sin);

    const o = { fondo: 'transparente', color: 'principal', puntos: 'circulos', esquinas: 'circulo', centro: 'logo' };
    const transparente = (await pedir(`/svg/excursion-museo?${new URLSearchParams(o)}`)).texto;
    expect(transparente).toBe(como(o));
    const fondoBlanco = /<rect width="[\d.]+" height="[\d.]+" fill="#fff"\/>/;
    expect(sin).toMatch(fondoBlanco);
    expect(transparente).not.toMatch(fondoBlanco);
    expect(seLee(transparente, corta)).toBe(true);

    const conMarco = (await pedir('/svg/excursion-museo?marco=escaneame')).texto;
    expect(proporcion(conMarco)).toBeGreaterThan(1);
    expect(seLee(conMarco, corta)).toBe(true);
    // Un texto libre raro no rompe nada: se dibuja con trazos, nunca como texto del SVG.
    const libre = await pedir(`/svg/excursion-museo?marco=libre&texto=${encodeURIComponent('<b>&"😀')}`);
    expect(libre.estado).toBe(200);
    expect(libre.texto).not.toContain('<b>');

    const png = await pedir('/png/excursion-museo?fondo=transparente&color=oscuro');
    expect(png.estado).toBe(200);
    expect(png.tipo).toContain('image/png');
  });

  it('otras webs pueden poner el QR en un <img>; el resto de la app sigue solo para ella', async () => {
    const corp = async (ruta: string) => (await fetch(BASE + ruta, { redirect: 'manual' })).headers.get('cross-origin-resource-policy');
    expect(await corp('/svg/excursion-museo?centro=logo')).toBe('cross-origin');
    expect(await corp('/png/excursion-museo')).toBe('cross-origin');
    expect(await corp('/excursion-museo')).toBe('same-origin');
    expect(await corp('/entrar')).toBe('same-origin');
  });

  it('el SVG del QR no pide nada a la red (sirve guardado, sin conexión)', async () => {
    for (const consulta of ['', '?marco=escaneame&centro=logo', '?marco=nombre']) {
      const svg = (await pedir(`/svg/excursion-museo${consulta}`)).texto;
      expect(svg.replace(/\sxmlns(:\w+)?="[^"]*"/g, '')).not.toMatch(/https?:|<image|<use|@import|<text|url\((?!#)/);
    }
  });
});

describe('entrada', () => {
  it('no deja entrar a cuentas excluidas (alumnos) ni de fuera', async () => {
    const alumno = await pedir('/entrar/prueba', { cuerpo: { correo: 'nombre2012a@colegio.example' } });
    expect(alumno.estado).toBe(403);
    expect(alumno.texto).toContain('Esta cuenta no tiene acceso');
    expect(alumno.galleta).toBeUndefined();
    const fuera = await pedir('/entrar/prueba', { cuerpo: { correo: 'alguien@gmail.com' } });
    expect(fuera.estado).toBe(403);
    expect(fuera.texto).toContain('no es del centro');
    expect((await bd.query("select 1 from usuarios where correo in ('nombre2012a@colegio.example', 'alguien@gmail.com')")).rowCount).toBe(0);
  });

  it('da de alta a un profesor nuevo la primera vez que entra', async () => {
    const g = await entrarComo('marta.diaz@colegio.example');
    expect((await pedir('/panel', { galleta: g })).estado).toBe(200);
    expect((await bd.query("select 1 from usuarios where correo = 'marta.diaz@colegio.example' and not admin")).rowCount).toBe(1);
  });

  it('pide estilos y JavaScript con la huella de su contenido, para que una actualización se vea sin recargar', async () => {
    const pagina = (await pedir('/')).texto;
    const estilos = pagina.match(/href="(\/estaticos\/estilos\.css\?v=[0-9a-f]{10})"/)?.[1];
    expect(estilos).toBeDefined();
    expect(pagina).toMatch(/\/marca\/marca\.css\?v=[0-9a-f]{10}/);
    expect((await pedir(estilos!)).tipo).toContain('text/css');
    expect((await pedir('/marca/fondo-informe.png')).tipo).toContain('image/png');
  });

  it('el panel pide haber entrado, y al entrar lleva adonde se iba', async () => {
    const fuera = await pedir(`/panel/enlaces/${ids.museo}`);
    expect(fuera.destino).toBe('/');
    const r = await pedir('/entrar/prueba', { galleta: fuera.galleta, cuerpo: { correo: 'ana.perez@colegio.example' } });
    expect(r.destino).toBe(`/panel/enlaces/${ids.museo}`);
  });

  it('los correos de ADMINISTRADORES entran como administradores (así se nombra al primero)', async () => {
    const g = await entrarComo('jefe.estudios@colegio.example');
    expect((await pedir('/panel/usuarios', { galleta: g })).estado).toBe(200);
  });

  it('a quien se le quita el acceso, se le cierran las sesiones y no puede volver a entrar', async () => {
    const pedro = await entrarComo('pedro.leon@colegio.example');
    expect((await pedir('/panel', { galleta: pedro })).estado).toBe(200);
    const admin = await entrarComo('luis.gomez@colegio.example');
    const { rows: [u] } = await bd.query<{ id: number }>("select id from usuarios where correo = 'pedro.leon@colegio.example'");
    expect((await pedir(`/panel/usuarios/${u.id}/acceso`, { galleta: admin, cuerpo: { bloqueado: 'si' } })).estado).toBe(302);
    expect((await pedir('/panel', { galleta: pedro })).destino).toBe('/');
    const otra = await pedir('/entrar/prueba', { cuerpo: { correo: 'pedro.leon@colegio.example' } });
    expect(otra.estado).toBe(403);
    expect(otra.texto).toContain('ya no tiene acceso');
    // Nadie se lo quita a sí mismo, y se puede devolver.
    const { rows: [luis] } = await bd.query<{ id: number }>("select id from usuarios where correo = 'luis.gomez@colegio.example'");
    await pedir(`/panel/usuarios/${luis.id}/acceso`, { galleta: admin, cuerpo: { bloqueado: 'si' } });
    expect((await pedir('/panel/usuarios', { galleta: admin })).estado).toBe(200);
    await pedir(`/panel/usuarios/${u.id}/acceso`, { galleta: admin, cuerpo: { bloqueado: 'no' } });
    expect((await pedir('/entrar/prueba', { cuerpo: { correo: 'pedro.leon@colegio.example' } })).estado).toBe(302);
  });

  it('rechaza formularios que no vienen de la propia app', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const r = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'https://example.com', nombre: 'otro-sitio' }, origen: 'https://malo.example.com' });
    expect(r.estado).toBe(403);
    expect((await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'https://example.com', nombre: 'sin-origen' }, origen: null })).estado).toBe(403);
    // El mismo servidor con otro esquema tampoco vale.
    const esquema = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'https://example.com', nombre: 'otro-esquema' }, origen: BASE.replace('http:', 'https:') });
    expect(esquema.estado).toBe(403);
  });
});

describe('panel', () => {
  it('crea un enlace con nombre automático o propio, y funciona al momento', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const r = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'https://example.com/menu', nombre: 'Menu-Octubre', titulo: 'Menú' } });
    expect(r.estado).toBe(302);
    expect((await pedir('/menu-octubre')).destino).toBe('https://example.com/menu');
    const auto = (await pedir('/panel/nombre?valor=', { galleta: g })).texto;
    expect(auto).toContain('problema');
  });

  it('no deja repetir nombres, ni con otras mayúsculas, ni usar nombres de la app', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    for (const nombre of ['excursion-museo', 'EXCURSION-MUSEO', 'qx7b', 'panel', 'con espacio']) {
      const r = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'https://example.com', nombre } });
      expect(r.estado, nombre).toBe(422);
    }
    const mal = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: 'javascript:alert(1)', nombre: 'malo' } });
    expect(mal.estado).toBe(422);
    const bucle = await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino: `${BASE}/excursion-museo`, nombre: 'bucle' } });
    expect(bucle.estado).toBe(422);
    expect(JSON.parse((await pedir('/panel/nombre?valor=Excursion-Museo', { galleta: g })).texto).problema).toContain('ya existe');
  });

  it('cada profesor ve y toca solo lo suyo; el administrador, todo', async () => {
    const marta = await entrarComo('marta.diaz@colegio.example');
    expect((await pedir(`/panel/enlaces/${ids.museo}`, { galleta: marta })).estado).toBe(404);
    expect((await pedir(`/panel/enlaces/${ids.museo}/borrar`, { galleta: marta, cuerpo: {} })).estado).toBe(404);
    expect((await pedir('/panel/todos', { galleta: marta })).estado).toBe(404);
    const luis = await entrarComo('luis.gomez@colegio.example');
    expect((await pedir(`/panel/enlaces/${ids.museo}`, { galleta: luis })).estado).toBe(200);
    expect((await pedir('/panel/todos', { galleta: luis })).texto).toContain('excursion-museo');
  });

  it('pausar un enlace lo para al momento, y activarlo lo devuelve', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    await pedir(`/panel/enlaces/${ids.qx7b}/activo`, { galleta: g, cuerpo: {} });
    expect((await pedir('/Qx7b')).estado).toBe(404);
    await pedir(`/panel/enlaces/${ids.qx7b}/activo`, { galleta: g, cuerpo: {} });
    expect((await pedir('/Qx7b')).estado).toBe(302);
  });

  it('al editar se puede conservar un nombre heredado que hoy no se permitiría', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const r = await pedir(`/panel/enlaces/${ids.pana}`, { galleta: g, cuerpo: { nombre: 'otoño', destino: 'https://drive.example.com/audio2', titulo: 'Audio', activo: 'si' } });
    expect(r.estado).toBe(302);
    expect((await pedir('/oto%C3%B1o')).destino).toBe('https://drive.example.com/audio2');
  });

  it('el creador de QR da SVG, PNG y PDF, y comprueba que se lee', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const base = `/panel/enlaces/${ids.museo}/qr`;
    expect((await pedir(base, { galleta: g })).estado).toBe(200);
    expect((await pedir(`${base}.svg?color=verde&puntos=circulos`, { galleta: g })).tipo).toContain('image/svg+xml');
    expect((await pedir(`${base}.png?tamano=folio`, { galleta: g })).tipo).toContain('image/png');
    expect((await pedir(`${base}.pdf?tamano=cartel&descargar=1`, { galleta: g })).tipo).toContain('application/pdf');
    expect(JSON.parse((await pedir(`${base}.json?marco=nombre`, { galleta: g })).texto)).toEqual({ seLee: true });
    // La descarga guarda las opciones como preferidas.
    expect((await bd.query("select preferencias_qr->>'tamano' as t from usuarios where correo = 'ana.perez@colegio.example'")).rows[0].t).toBe('cartel');
  });

  it('el administrador puede pasar los enlaces de un profesor a otro', async () => {
    const luis = await entrarComo('luis.gomez@colegio.example');
    const r = await pedir('/panel/usuarios/pasar', { galleta: luis, cuerpo: { de: String(ids.luis), a: String(ids.ana) } });
    expect(r.destino).toBe('/panel/usuarios?hecho=1');
    expect((await bd.query('select usuario_id from enlaces where id = $1', [ids.info])).rows[0].usuario_id).toBe(ids.ana);
  });
});

describe('avisos de enlaces que no abren', () => {
  let destinos: Server;
  let web = '';
  beforeAll(async () => {
    destinos = http.createServer((req, res) => {
      if (req.url === '/bien') return res.end('ok');
      if (req.url === '/privado') { res.writeHead(302, { location: `${web}/ServiceLogin` }); return res.end(); }
      if (req.url === '/ServiceLogin') return res.end('inicia sesión');
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>(ok => destinos.listen(0, '127.0.0.1', ok));
    web = `http://127.0.0.1:${(destinos.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise(ok => destinos.close(ok)));

  const crear = async (g: string, nombre: string, destino: string) => {
    await pedir('/panel/enlaces', { galleta: g, cuerpo: { destino, nombre, titulo: nombre } });
    return (await bd.query<{ id: number }>('select id from enlaces where nombre = $1', [nombre])).rows[0].id;
  };

  it('«Comprobar ahora» marca el enlace roto, sale en «Con problemas» y se limpia al cambiar el destino', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const id = await crear(g, 'roto-de-prueba', `${web}/ya-no-esta`);
    await pedir(`/panel/enlaces/${id}/comprobar`, { galleta: g, cuerpo: {} });
    expect((await pedir(`/panel/enlaces/${id}`, { galleta: g })).texto).toContain('Este enlace no abre');
    const lista = await pedir('/panel?problemas=1', { galleta: g });
    expect(lista.texto).toContain('roto-de-prueba');
    expect(lista.texto).toContain('No abre');
    expect((await pedir('/panel', { galleta: g })).texto).toMatch(/necesita revisión|necesitan revisión/);
    await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: { nombre: 'roto-de-prueba', destino: `${web}/bien`, titulo: 'Arreglado', activo: 'si' } });
    expect((await bd.query('select problema from enlaces where id = $1', [id])).rows[0].problema).toBeNull();
    await pedir(`/panel/enlaces/${id}/comprobar`, { galleta: g, cuerpo: {} });
    expect((await pedir(`/panel/enlaces/${id}`, { galleta: g })).texto).toContain('Abre bien');
  });

  it('«Dar por bueno» vale para los avisos, no para los enlaces rotos', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const aviso = await crear(g, 'privado-de-prueba', `${web}/privado`);
    const roto = await crear(g, 'otro-roto', `${web}/nada`);
    for (const id of [aviso, roto]) {
      await pedir(`/panel/enlaces/${id}/comprobar`, { galleta: g, cuerpo: {} });
      await pedir(`/panel/enlaces/${id}/ignorar`, { galleta: g, cuerpo: {} });
    }
    const estado = async (id: number) => (await bd.query('select problema, aviso_ignorado from enlaces where id = $1', [id])).rows[0];
    expect(await estado(aviso)).toEqual({ problema: 'pide-sesion', aviso_ignorado: true });
    expect(await estado(roto)).toEqual({ problema: 'no-existe', aviso_ignorado: false });
    expect((await pedir('/panel?problemas=1', { galleta: g })).texto).not.toContain('privado-de-prueba');
  });
});

describe('páginas con varios enlaces', () => {
  it('se crea, se rellena y se ve en su dirección, contando la visita', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const r = await pedir('/panel/paginas', { galleta: g, cuerpo: {} });
    const id = Number(r.destino!.match(/enlaces\/(\d+)/)![1]);
    const guardar = await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: {
      titulo: '3.º de Primaria', nombre: '3primaria', descripcion: 'Todo lo del curso.', activo: 'si',
      elemento_titulo: ['Horario', 'Libros', ''], elemento_url: ['https://colegio.example/horario', 'https://colegio.example/libros', ''],
    } });
    expect(guardar.estado).toBe(302);
    const pagina = await pedir('/3PRIMARIA');
    expect(pagina.estado).toBe(200);
    expect(pagina.texto).toContain('3.º de Primaria');
    expect(pagina.texto).toContain('https://colegio.example/libros');
    await new Promise(ok => setTimeout(ok, 200));
    expect(await visitas(id)).toBe(1);
    expect((await pedir('/panel', { galleta: g })).texto).toContain('Página con 2 enlaces');
  });

  it('valida los enlaces de la página', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const id = Number((await pedir('/panel/paginas', { galleta: g, cuerpo: {} })).destino!.match(/enlaces\/(\d+)/)![1]);
    const mal = await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: { titulo: 'Mal', nombre: 'pagina-mal', elemento_titulo: ['Uno'], elemento_url: ['no es una dirección'] } });
    expect(mal.estado).toBe(422);
    expect(mal.texto).toContain('Enlace 1');
    const muchos = Array.from({ length: 31 }, (_, i) => `https://colegio.example/${i}`);
    expect((await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: { titulo: 'Muchos', nombre: 'pagina-mal', elemento_titulo: muchos.map(() => 'x'), elemento_url: muchos } })).estado).toBe(422);
  });
  it('un aviso de uno de sus enlaces se puede dar por bueno, y guardar la página no borra desde cuándo falla', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const id = Number((await pedir('/panel/paginas', { galleta: g, cuerpo: {} })).destino!.match(/enlaces\/(\d+)/)![1]);
    const datos = { titulo: 'Claustro', nombre: 'claustro', activo: 'si', elemento_titulo: ['Acta', 'Horario'], elemento_url: ['https://docs.example.com/acta', 'https://colegio.example/h'] };
    await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: datos });
    await bd.query(`update elementos set problema = 'pide-sesion', problema_detalle = 'Pide sesión.', problema_desde = '2026-01-05', comprobado = now()
                    where pagina_id = $1 and titulo = 'Acta'`, [id]);
    expect((await pedir('/panel?problemas=1', { galleta: g })).texto).toContain('Claustro');
    // Guardar otra vez, cambiando solo el título: se conserva desde cuándo falla.
    await pedir(`/panel/enlaces/${id}`, { galleta: g, cuerpo: { ...datos, titulo: 'Claustro de profesores' } });
    const { rows: [x] } = await bd.query<{ id: number; problema_desde: Date }>("select id, problema_desde from elementos where pagina_id = $1 and titulo = 'Acta'", [id]);
    expect(x.problema_desde.toISOString().slice(0, 10)).toBe('2026-01-05');
    expect((await pedir(`/panel/enlaces/${id}/elementos/${x.id}/ignorar`, { galleta: g, cuerpo: {} })).estado).toBe(302);
    expect((await pedir('/panel?problemas=1', { galleta: g })).texto).not.toContain('Claustro de profesores');
    // Otro profesor no puede dar por bueno lo de una página que no es suya.
    const marta = await entrarComo('marta.diaz@colegio.example');
    expect((await pedir(`/panel/enlaces/${id}/elementos/${x.id}/ignorar`, { galleta: marta, cuerpo: {} })).estado).toBe(404);
  });
});

describe('sacar los datos', () => {
  it('cada uno descarga sus enlaces en CSV; todos, solo un administrador; y nada se toma por fórmula', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    await bd.query("update enlaces set titulo = '=HIPERVINCULO(\"x\")' where id = $1", [ids.museo]);
    const mios = await pedir('/panel/exportar.csv', { galleta: g });
    expect(mios.tipo).toContain('text/csv');
    expect(mios.texto).toContain('excursion-museo');
    const filas = (t: string) => t.split('\r\n').slice(1).filter(Boolean);
    expect(filas(mios.texto).every(f => f.includes('ana.perez@colegio.example'))).toBe(true);
    expect(mios.texto).toContain(";\"'=HIPERVINCULO(\"\"x\"\")\";");
    // Sin ser administrador, ?todos=1 da lo suyo y nada más.
    expect(filas((await pedir('/panel/exportar.csv?todos=1', { galleta: g })).texto).every(f => f.includes('ana.perez@colegio.example'))).toBe(true);
    await bd.query("insert into enlaces (nombre, destino, titulo, usuario_id) values ('de-luis-csv', 'https://colegio.example/l', 'De Luis', $1)", [ids.luis]);
    const admin = await entrarComo('luis.gomez@colegio.example');
    expect((await pedir('/panel/exportar.csv?todos=1', { galleta: admin })).texto).toContain('de-luis-csv');
    expect((await pedir('/panel/exportar.csv', { galleta: g })).texto).not.toContain('de-luis-csv');
    // fetch quita la marca BOM al leer el texto: se mira en la función.
    expect((await pedir('/panel/visitas.csv', { galleta: g })).texto.split('\r\n')[0]).toBe('nombre;día;visitas');
    const { aCsv } = await import('../src/enlaces.ts');
    expect(aCsv([['=1+1', 'a;b']])).toBe('\ufeff\'=1+1;"a;b"\r\n');
    await bd.query("update enlaces set titulo = 'excursion-museo' where id = $1", [ids.museo]);
  });
});

describe('ayuda e impresión', () => {
  it('la bienvenida sale hasta que se cierra, y la ayuda siempre está', async () => {
    const g = await entrarComo('nuevo.profe@colegio.example');
    expect((await pedir('/panel', { galleta: g })).texto).toContain('Esto es lo que puedes hacer aquí');
    await pedir('/panel/ayuda/cerrar', { galleta: g, cuerpo: { volver: '/panel' } });
    expect((await pedir('/panel', { galleta: g })).texto).not.toContain('Esto es lo que puedes hacer aquí');
    expect((await pedir('/panel/ayuda', { galleta: g })).texto).toContain('Preguntas frecuentes');
  });

  it('el cartel y las pegatinas se descargan en PDF', async () => {
    const g = await entrarComo('ana.perez@colegio.example');
    const base = `/panel/enlaces/${ids.museo}`;
    expect((await pedir(`${base}/cartel.pdf?cartel_tamano=a3&cartel_texto=Hola`, { galleta: g })).tipo).toContain('application/pdf');
    expect((await pedir(`${base}/pegatinas.pdf?hoja=40-52x29&empezar=5&cuantas=3`, { galleta: g })).tipo).toContain('application/pdf');
    expect((await pedir(`${base}/pegatinas.pdf?hoja=medida&m_columnas=9&m_ancho=60`, { galleta: g })).estado).toBe(422);
    const marta = await entrarComo('marta.diaz@colegio.example');
    expect((await pedir(`${base}/cartel.pdf`, { galleta: marta })).estado).toBe(404);
  });
});

describe('informe mensual por correo', () => {

  it('le llega a quien tiene algo roto, en una sola ronda al mes, y nunca los avisos dados por buenos ni lo que no tiene dueño', async () => {
    await bd.query('delete from informes');
    await bd.query('delete from rondas_informe');
    const id = (correo: string) => bd.query<{ id: number }>('select id from usuarios where correo = $1', [correo]).then(r => r.rows[0].id);
    const luis = await id('luis.gomez@colegio.example'), marta = await id('marta.diaz@colegio.example');
    // Todo lo de antes, limpio; luego: Luis con uno roto; Marta con un aviso dado por bueno; uno roto sin dueño.
    await bd.query('update enlaces set problema = null, aviso_ignorado = false');
    await bd.query('delete from elementos');
    const nuevo = (nombre: string, dueno: number | null, problema: string, ignorado = false) => bd.query(
      `insert into enlaces (nombre, destino, titulo, usuario_id, problema, problema_detalle, problema_desde, aviso_ignorado)
       values ($1, 'https://colegio.example/x', $1, $2, $3, 'Detalle de prueba.', now(), $4)`, [nombre, dueno, problema, ignorado]);
    await nuevo('informe-roto', luis, 'no-existe');
    await nuevo('informe-aviso', marta, 'pide-sesion', true);
    await nuevo('informe-huerfano', null, 'no-existe');

    const cartero = crearCartero({ CORREO_A_CARPETA: CARPETA_CORREO }, 'enlaces')!;
    const cx = contexto(BASE, 'Colegio Ejemplo');
    const antes = readdirSync(CARPETA_CORREO).length;
    expect(await enviarInformes(bd, cartero, '2026-11', cx)).toBe(1);
    const nuevos = readdirSync(CARPETA_CORREO).filter(f => f.endsWith('.eml')).sort().slice(-1);
    const eml = readFileSync(`${CARPETA_CORREO}/${nuevos[0]}`, 'utf8');
    expect(eml).toContain('luis.gomez@colegio.example');
    expect(eml).not.toContain('informe-huerfano');
    expect(readdirSync(CARPETA_CORREO).length).toBe(antes + 2);  // .eml y .html
    // Repetir el mismo mes no envía nada; al mes siguiente, tampoco, si no ha aparecido nada nuevo.
    expect(await enviarInformes(bd, cartero, '2026-11', cx)).toBe(0);
    expect(await enviarInformes(bd, cartero, '2026-12', cx)).toBe(0);
    // Algo que se rompe después de la ronda del mes espera a la del mes siguiente (y a Marta, que nunca ha recibido
    // ninguno, tampoco le llega a mitad de mes).
    await new Promise(ok => setTimeout(ok, 20));
    await nuevo('informe-roto-2', luis, 'no-responde');
    await nuevo('informe-marta', marta, 'no-existe');
    expect(await enviarInformes(bd, cartero, '2026-12', cx)).toBe(0);
    expect(await enviarInformes(bd, cartero, '2027-01', cx)).toBe(2);
    // La copia en HTML (el .eml va codificado): el enlace nuevo, marcado y el primero de su grupo.
    const html = readdirSync(CARPETA_CORREO).filter(f => f.endsWith('.html')).map(f => readFileSync(`${CARPETA_CORREO}/${f}`, 'utf8'))
      .find(h => h.includes('informe-roto-2'))!;
    expect(html).toContain('NUEVO');
    expect(html.indexOf('informe-roto-2')).toBeLessThan(html.indexOf('>informe-roto<'));
  });

  it('un enlace con problemas que cambia de dueño es nuevo para quien lo recibe, aunque ya haya tenido informe', async () => {
    await bd.query('delete from informes');
    await bd.query('delete from rondas_informe');
    await bd.query('update enlaces set problema = null, aviso_ignorado = false');
    const id = (correo: string) => bd.query<{ id: number }>('select id from usuarios where correo = $1', [correo]).then(r => r.rows[0].id);
    const luis = await id('luis.gomez@colegio.example'), marta = await id('marta.diaz@colegio.example');
    const roto = (nombre: string, dueno: number) => bd.query<{ id: number }>(
      `insert into enlaces (nombre, destino, titulo, usuario_id, problema, problema_detalle, problema_desde)
       values ($1, 'https://colegio.example/x', $1, $2, 'no-existe', 'Detalle de prueba.', now()) returning id`, [nombre, dueno])
      .then(r => r.rows[0].id);
    await roto('traspaso-de-luis', luis);
    const pasa = await roto('traspaso-que-pasa', luis);
    await roto('traspaso-de-marta', marta);
    const cartero = crearCartero({ CORREO_A_CARPETA: CARPETA_CORREO }, 'enlaces')!;
    const cx = contexto(BASE, 'Colegio Ejemplo');
    expect(await enviarInformes(bd, cartero, '2027-02', cx)).toBe(2);

    // Luis le pasa uno a Marta: al mes siguiente, a ella le llega (marcado como nuevo); a Luis, nada.
    await new Promise(ok => setTimeout(ok, 20));
    await cambiarDueno(bd, pasa, marta);
    expect(await enviarInformes(bd, cartero, '2027-03', cx)).toBe(1);
    const html = readdirSync(CARPETA_CORREO).filter(f => f.endsWith('.html')).map(f => readFileSync(`${CARPETA_CORREO}/${f}`, 'utf8'))
      .filter(h => h.includes('traspaso-que-pasa') && h.includes('NUEVO'));
    expect(html).toHaveLength(1);
    expect(html[0]).toContain('traspaso-de-marta');
    expect(html[0]).not.toContain('traspaso-de-luis');
  });

  it('un envío que seguro que no ha salido se reintenta; si no se sabe si ha salido, no se repite', async () => {
    await bd.query('delete from informes');
    await bd.query('delete from rondas_informe');
    await bd.query('update enlaces set problema = null, aviso_ignorado = false');
    await bd.query('delete from elementos');
    await entrarComo('marta.diaz@colegio.example');
    await bd.query(
      `insert into enlaces (nombre, destino, titulo, usuario_id, problema, problema_detalle, problema_desde)
       select 'reintento-de-' || split_part(correo, '.', 1), 'https://colegio.example/x', 'Reintento', id, 'no-existe', 'Detalle de prueba.', now()
       from usuarios where correo in ('luis.gomez@colegio.example', 'marta.diaz@colegio.example')`);
    const cx = contexto(BASE, 'Colegio Ejemplo');
    // A Luis, el servidor de correo se lo rechaza; con Marta, la conexión se corta sin respuesta.
    const intentos: string[] = [];
    const averiado = {
      remitente: 'enlaces@colegio.example', descripcion: 'correo averiado',
      async enviar(c: { para: string }) {
        intentos.push(c.para);
        throw c.para.startsWith('luis.') ? new NoSalio(new Error('421 4.7.0 Vuelve luego')) : new Error('Connection closed unexpectedly');
      },
    };
    expect(await enviarInformes(bd, averiado, '2027-04', cx)).toBe(0);
    expect(intentos.sort()).toEqual(['luis.gomez@colegio.example', 'marta.diaz@colegio.example']);
    const ronda = () => bd.query<{ completa: boolean }>("select completa from rondas_informe where mes = '2027-04'").then(r => r.rows[0].completa);
    expect(await ronda()).toBe(false);

    // En la vuelta siguiente, con el correo ya en marcha, solo se repite el de Luis, y la ronda queda hecha.
    const cartero = crearCartero({ CORREO_A_CARPETA: CARPETA_CORREO }, 'enlaces')!;
    const correos = () => readdirSync(CARPETA_CORREO).filter(f => f.endsWith('.eml')).sort();
    const antes = correos().length;
    expect(await enviarInformes(bd, cartero, '2027-04', cx)).toBe(1);
    expect(correos()).toHaveLength(antes + 1);
    expect(readFileSync(`${CARPETA_CORREO}/${correos().at(-1)}`, 'utf8')).toContain('luis.gomez@colegio.example');
    expect(await ronda()).toBe(true);
    expect(await enviarInformes(bd, cartero, '2027-04', cx)).toBe(0);
    expect(correos()).toHaveLength(antes + 1);
  });

  it('un administrador puede enviarse una prueba, y en Usuarios se ve quién tiene enlaces rotos', async () => {
    const luis = await entrarComo('luis.gomez@colegio.example');
    const r = await pedir('/panel/usuarios/informe-prueba', { galleta: luis, cuerpo: {} });
    expect(r.destino).toBe('/panel/usuarios?prueba=enviada');
    const ultimo = readdirSync(CARPETA_CORREO).filter(f => f.endsWith('.eml')).sort().at(-1)!;
    expect(readFileSync(`${CARPETA_CORREO}/${ultimo}`, 'utf8')).toMatch(/\[Prueba\]/);
    const usuarios = (await pedir('/panel/usuarios', { galleta: luis })).texto;
    expect(usuarios).toContain('Informe mensual por correo');
    expect(usuarios).toContain('fila-rota');
    expect(usuarios).toContain('Último informe:');
  });
});

describe('peticiones malintencionadas', () => {
  it('un formulario comprimido con bytes de más al final no tumba la app (GHSA-27r3-jxmh-p828)', async () => {
    const { gzipSync } = await import('node:zlib');
    const cuerpo = Buffer.concat([gzipSync('a=1'), Buffer.from('bytes de más')]);
    const estado = await new Promise<number>((ok, mal) => {
      const req = http.request(`${BASE}/yourls-api.php`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-encoding': 'gzip', 'content-length': cuerpo.length },
      }, r => { r.resume(); r.on('end', () => ok(r.statusCode!)); });
      req.on('error', mal);
      req.end(cuerpo);
    });
    expect(estado).toBe(415);
    // El error llegaba después de contestar: se da un momento y se comprueba que sigue en pie.
    await new Promise(r => setTimeout(r, 300));
    expect((await pedir('/excursion-museo')).estado).toBe(302);
  });
});
