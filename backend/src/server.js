import HyperExpress from 'hyper-express';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import fs from 'fs';
import { createHash } from 'crypto';

// Railway termina el TLS/HTTP delante de la app: el IP del socket siempre es
// un proxy interno (100.64.0.x) y cambia entre peticiones. Sin trust_proxy,
// request.ip rompe la validacion de tokens, comparte buckets de rate-limit
// entre usuarios distintos, banea a cualquiera tras un proxy en el honeypot
// y ensucia el AccessLog. Con el, se usa el IP real del visitante que
// Railway informa en X-Forwarded-For (verificado en la fuente de
// hyper-express 6.14.12: usa la primera entrada del header).
const app = new HyperExpress.Server({ trust_proxy: true });

/**
 * El age gate, leido una sola vez al arrancar.
 *
 * Antes se copiaba de public/ a dist/ con un script aparte que no estaba en
 * el repositorio, asi que el contenedor arrancaba y moria al no encontrarlo.
 * Leerlo aqui quita esa pieza: si el fichero falta, el fallo sale una vez al
 * arrancar y se ve, en vez de en cada visita.
 */
const PLANTILLA_AGE_GATE = fs.readFileSync(
  new URL('../public/age-gate.html', import.meta.url),
  'utf8'
);

/**
 * Los textos, por idioma.
 *
 * Anadir uno nuevo es anadir una entrada aqui y su codigo en IDIOMAS: la
 * plantilla y la logica no se tocan. De momento solo hay dos.
 */
const TEXTOS = {
  es: {
    LANG: 'es',
    TITULO: 'Verificación de edad',
    DESC: 'Confirma que eres mayor de 18 años para continuar',
    H1: 'Verificación de edad',
    TEXTO: 'Confirma que tienes <strong>más de 18 años</strong> para continuar',
    NAVEGADOR: 'Se abrirá en tu navegador',
    BOTON: 'Tengo más de 18',
    ABRIENDO: 'Abriendo…',
    LLEVANDO: 'Te estamos llevando…',
    CONTINUAR: 'Continuar'
  },
  en: {
    LANG: 'en',
    TITULO: 'Age verification',
    DESC: 'Confirm you are over 18 to continue',
    H1: 'Age verification',
    TEXTO: 'Confirm you are <strong>over 18</strong> to continue',
    NAVEGADOR: 'It will open in your browser',
    BOTON: 'I am over 18',
    ABRIENDO: 'Opening…',
    LLEVANDO: 'Taking you there…',
    CONTINUAR: 'Continue'
  }
};

const IDIOMAS = Object.keys(TEXTOS);
const POR_DEFECTO = 'en';

// Paises donde el espanol es lengua oficial. Solo se usan si el navegador no
// dice nada, que es raro.
const PAISES_ES = new Set([
  'ES', 'MX', 'CO', 'AR', 'PE', 'VE', 'CL', 'EC', 'GT', 'CU', 'BO', 'DO',
  'HN', 'PY', 'SV', 'NI', 'CR', 'PA', 'UY', 'PR', 'GQ'
]);

/**
 * Que idioma le toca a quien entra.
 *
 * Primero lo que pide el navegador, que es el unico dato que habla de la
 * PERSONA: el idioma que lleva configurado en el movil. La IP solo dice desde
 * donde se conecta —un colombiano en Madrid o un ingles en Mexico darian el
 * idioma equivocado— asi que queda de respaldo, por si la cabecera no viene.
 *
 * Esto cambia las PALABRAS y nada mas. La pagina, el recorrido y el destino
 * son los mismos para todo el mundo.
 */
function idiomaDe(request) {
  // 1. Lo que pide el navegador: "es-ES,es;q=0.9,en;q=0.8"
  const pedido = request.headers['accept-language'] || '';
  const preferencias = pedido
    .split(',')
    .map((trozo) => {
      const [etiqueta, q] = trozo.trim().split(';q=');
      return { codigo: etiqueta.trim().slice(0, 2).toLowerCase(), peso: q ? parseFloat(q) : 1 };
    })
    .filter((p) => p.codigo)
    .sort((a, b) => b.peso - a.peso);

  const coincide = preferencias.find((p) => IDIOMAS.includes(p.codigo));
  if (coincide) return coincide.codigo;

  // 2. Respaldo: el pais, si algo delante lo informa.
  const pais = (
    request.headers['cf-ipcountry'] ||
    request.headers['x-vercel-ip-country'] ||
    request.headers['x-country-code'] ||
    ''
  ).toUpperCase();
  if (PAISES_ES.has(pais)) return 'es';

  return POR_DEFECTO;
}

/** Rellena la plantilla. Se hace una vez por idioma al arrancar, no por visita. */
function pintarAgeGate(t) {
  return Object.keys(t).reduce(
    (html, hueco) => html.split(`{{${hueco}}}`).join(t[hueco]),
    PLANTILLA_AGE_GATE
  );
}

const AGE_GATE = Object.fromEntries(IDIOMAS.map((c) => [c, pintarAgeGate(TEXTOS[c])]));
const prisma = new PrismaClient();
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');

/**
 * Clics unicos: una fila por enlace e IP.
 *
 * Es lo que se le paga a los clippers de Shimka Clips (lo lee su bot), asi que
 * aqui un clic solo cuenta la PRIMERA vez que una IP pasa el age gate de ese
 * enlace. `clickCount` sigue subiendo en cada visita como siempre: este conteo
 * va aparte y no cambia nada de lo que ya habia.
 *
 * La IP no se guarda tal cual: se guarda su huella (sha256 con sal). Sirve para
 * saber si ya se conto y no para saber quien es.
 *
 * La tabla se crea sola al arrancar (CREATE IF NOT EXISTS). Tambien esta en
 * schema.prisma con la misma forma, para que un `prisma db push` no la borre.
 */
const SAL_CLICS = process.env.CLICS_SAL || 'shimka-clips';

prisma
  .$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ClickUnico" (
      "id"        TEXT NOT NULL,
      "variantId" TEXT NOT NULL,
      "ipHash"    TEXT NOT NULL,
      "pais"      TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "ClickUnico_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "ClickUnico_variantId_fkey" FOREIGN KEY ("variantId")
        REFERENCES "LinkVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE
    )`)
  .then(() => prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "ClickUnico_variantId_ipHash_key" ON "ClickUnico"("variantId", "ipHash")`))
  .then(() => prisma.$executeRawUnsafe(
    `CREATE INDEX IF NOT EXISTS "ClickUnico_createdAt_idx" ON "ClickUnico"("createdAt")`))
  .then(() => prisma.$executeRawUnsafe(
    `ALTER TABLE "LinkVariant" ADD COLUMN IF NOT EXISTS "lastClickAt" TIMESTAMP(3)`))
  .then(() => console.log('✓ Tabla ClickUnico y lastClickAt listas'))
  .catch((e) => console.error(`ClickUnico: ${e.message}`));

/**
 * Destinos con nombre y visitas.
 *
 * Destino: cada influencer puede tener varios sitios a los que mandar sus
 * enlaces ("IG gym", "Free trial 7 dias"...). Un enlace con `destinoId` va a
 * ese destino; sin el, va al de siempre, el `urlDestino` de su ficha (el
 * destino por defecto de su red). Asi los enlaces que ya existian no cambian.
 *
 * Visita: una fila cada vez que alguien ve el age gate (paso 1) y otra cuando
 * lo pasa (paso 2). Es lo que permite saber cuanta gente se queda en el age
 * gate, de que pais llega, con que movil y desde que app. La IP no se guarda:
 * solo su huella, como en ClickUnico.
 *
 * Se crean al arrancar y el servidor no escucha hasta que estan: la consulta
 * de cada enlace ya pide `destinoId` y fallaria si la columna no existiera.
 */
const TABLAS_NUEVAS = [
  `CREATE TABLE IF NOT EXISTS "Destino" (
     "id"           TEXT NOT NULL,
     "influencerId" TEXT NOT NULL,
     "nombre"       TEXT NOT NULL,
     "url"          TEXT NOT NULL,
     "tipo"         TEXT NOT NULL DEFAULT 'normal',
     "ofLinkId"     TEXT,
     "ofCuentaId"   TEXT,
     "createdBy"    TEXT,
     "archivedAt"   TIMESTAMP(3),
     "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "Destino_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "Destino_influencerId_fkey" FOREIGN KEY ("influencerId")
       REFERENCES "Influencer"("id") ON DELETE CASCADE ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "Destino_influencerId_idx" ON "Destino"("influencerId")`,
  `ALTER TABLE "LinkVariant" ADD COLUMN IF NOT EXISTS "destinoId" TEXT`,
  `CREATE INDEX IF NOT EXISTS "LinkVariant_destinoId_idx" ON "LinkVariant"("destinoId")`,
  `CREATE TABLE IF NOT EXISTS "Visita" (
     "id"          TEXT NOT NULL,
     "variantId"   TEXT NOT NULL,
     "destinoId"   TEXT,
     "paso"        SMALLINT NOT NULL,
     "ipHash"      TEXT,
     "pais"        TEXT,
     "dispositivo" TEXT,
     "app"         TEXT,
     "idioma"      TEXT,
     "esBot"       BOOLEAN NOT NULL DEFAULT false,
     "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "Visita_pkey" PRIMARY KEY ("id"),
     CONSTRAINT "Visita_variantId_fkey" FOREIGN KEY ("variantId")
       REFERENCES "LinkVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE
   )`,
  `CREATE INDEX IF NOT EXISTS "Visita_variantId_createdAt_idx" ON "Visita"("variantId", "createdAt")`,
  `CREATE INDEX IF NOT EXISTS "Visita_createdAt_idx" ON "Visita"("createdAt")`,
  // Analisis de trafico (dic 2026): de donde viene cada visita con mas detalle.
  // ciudad/region/zonaHoraria salen de Cloudflare ("Add visitor location
  // headers"); red/asn/esDatacenter, de IPinfo Lite si hay IPINFO_TOKEN.
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "ciudad" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "region" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "zonaHoraria" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "asn" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "red" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "esDatacenter" BOOLEAN`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "referer" TEXT`,
  `ALTER TABLE "Visita" ADD COLUMN IF NOT EXISTS "so" TEXT`,
  // Uso diario de ipwho.is (1.000 gratis al dia). Shimka Lab lo lee para la campana.
  `CREATE TABLE IF NOT EXISTS "UsoGeo" (
     "dia"       TEXT PRIMARY KEY,
     "consultas" INTEGER NOT NULL DEFAULT 0,
     "limite"    BOOLEAN NOT NULL DEFAULT false
   )`
];

async function prepararTablas() {
  for (const sql of TABLAS_NUEVAS) await prisma.$executeRawUnsafe(sql);
  console.log('✓ Tablas Destino y Visita listas');
}

/**
 * A donde va un enlace: su destino con nombre si lo tiene y sigue vivo; si no,
 * el de su ficha. Devuelve tambien que destino se uso, para la visita.
 */
async function destinoDe(variant) {
  if (variant.destinoId) {
    const filas = await prisma.$queryRaw`
      SELECT "url" FROM "Destino"
       WHERE "id" = ${variant.destinoId} AND "archivedAt" IS NULL`;
    const url = filas[0]?.url;
    if (url && url.startsWith('http')) return { url, destinoId: variant.destinoId };
  }
  return { url: variant.influencer.urlDestino, destinoId: null };
}

/* Lo que se apunta de cada visita: sacado de las cabeceras, nada mas. */
const UA_BOT = /bot|crawl|spider|preview|facebookexternalhit|facebot|whatsapp|telegram|slack|discord|embedly|curl|wget|python|headless|go-http|okhttp|java\//i;

function dispositivoDe(ua) {
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/android/i.test(ua)) return 'android';
  if (/windows|macintosh|linux|cros/i.test(ua)) return 'ordenador';
  return 'otro';
}

/** La app desde la que se abre, si es un navegador interno. */
function appDe(ua) {
  if (/instagram/i.test(ua)) return 'instagram';
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'facebook';
  if (/reddit/i.test(ua)) return 'reddit';
  if (/tiktok|musical_ly|bytedance/i.test(ua)) return 'tiktok';
  if (/snapchat/i.test(ua)) return 'snapchat';
  if (/twitter/i.test(ua)) return 'x';
  if (/telegram/i.test(ua)) return 'telegram';
  return 'navegador';
}

/** Sistema y version ("iOS 18", "Android 14"): los iPhone viejos y los raros dicen mucho. */
function soDe(ua) {
  let m = ua.match(/(?:iPhone|CPU) OS (\d+)/i);
  if (m) return `iOS ${m[1]}`;
  m = ua.match(/Android (\d+)/i);
  if (m) return `Android ${m[1]}`;
  if (/windows/i.test(ua)) return 'Windows';
  if (/macintosh/i.test(ua)) return 'macOS';
  if (/linux/i.test(ua)) return 'Linux';
  return null;
}

/** Cabecera de Cloudflare, ya decodificada (las ciudades vienen con %20 a veces). */
function cabecera(request, nombre) {
  const v = request.headers[nombre];
  if (!v) return null;
  try { return decodeURIComponent(String(v)).slice(0, 80); } catch { return String(v).slice(0, 80); }
}

/**
 * La red de una IP (IPinfo Lite, gratis): numero de red (ASN), nombre del
 * proveedor y si es un servidor/nube. Un clic desde Amazon, Google Cloud o un
 * hosting no es una persona con un movil: es un bot, un escaner o una VPN.
 *
 * Con IPINFO_TOKEN se usa IPinfo; sin el, ipwho.is (abajo). Se guarda en memoria 24 h por IP y se espera
 * como mucho 800 ms: si tarda mas, la visita se apunta sin esos datos. Nunca
 * retrasa la redireccion (registrarVisita no se espera).
 */
const IPINFO_TOKEN = process.env.IPINFO_TOKEN || '';
const cacheRed = new Map();
const NUBES = /amazon|aws|google|microsoft|azure|digitalocean|ovh|hetzner|linode|akamai|vultr|choopa|oracle|alibaba|tencent|m247|datacamp|leaseweb|contabo|scaleway|cloudflare|fastly|hostinger|ionos|godaddy|hosting|server|data ?cent|colo|vps|cdn77|zenlayer|psychz|quadranet|g-core|gcore|constant company|packet|equinix/i;

const IP_PRIVADA = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/i;

/**
 * Sin token de IPinfo: ipwho.is, lo mismo que usan los formularios de
 * shimka.team. Gratis y sin cuenta, 1.000 consultas al dia; como cada IP se
 * guarda 24 h, es una consulta por persona y dia. Da pais, region, ciudad,
 * zona horaria y la red (ASN e ISP).
 */
/** Apunta una consulta del dia (UTC, como cuenta ipwho.is) y, si toca, que se acabo el cupo. */
function apuntarUsoGeo(limite) {
  const dia = new Date().toISOString().slice(0, 10);
  prisma.$executeRaw`INSERT INTO "UsoGeo" ("dia", "consultas", "limite") VALUES (${dia}, 1, ${limite})
                     ON CONFLICT ("dia") DO UPDATE SET "consultas" = "UsoGeo"."consultas" + 1,
                                                      "limite" = "UsoGeo"."limite" OR ${limite}`
    .catch((e) => console.error(`UsoGeo: ${e.message}`));
}

async function ipwhois(ip) {
  const r = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: AbortSignal.timeout(1500) });
  let j = null;
  try { j = await r.json(); } catch {}
  // Sin cupo: 429/403, o success:false con un mensaje de limite.
  const sinCupo = r.status === 429 || r.status === 403 ||
    (j && j.success === false && /limit|quota|exceed|reached/i.test(String(j.message || '')));
  apuntarUsoGeo(sinCupo);
  if (!r.ok || !j || j.success === false) return null;
  const c = j.connection || {};
  const nombre = c.isp || c.org || null;
  return {
    asn: c.asn ? `AS${c.asn}` : null,
    red: nombre ? String(nombre).slice(0, 80) : null,
    esDatacenter: nombre ? NUBES.test(`${nombre} ${c.org || ''} ${c.domain || ''}`) : null,
    pais: j.country_code ? String(j.country_code).slice(0, 2).toUpperCase() : null,
    ciudad: j.city ? String(j.city).slice(0, 80) : null,
    region: j.region ? String(j.region).slice(0, 80) : null,
    zona: j.timezone?.id ? String(j.timezone.id).slice(0, 80) : null
  };
}

async function redDe(ip) {
  if (!ip || IP_PRIVADA.test(ip)) return null;
  const guardado = cacheRed.get(ip);
  if (guardado && Date.now() - guardado.en < 864e5) return guardado.datos;
  if (!IPINFO_TOKEN) {
    try {
      const datos = await ipwhois(ip);
      if (cacheRed.size > 50000) cacheRed.clear();
      if (datos) cacheRed.set(ip, { en: Date.now(), datos });
      return datos;
    } catch {
      return null;
    }
  }
  try {
    const r = await fetch(`https://api.ipinfo.io/lite/${encodeURIComponent(ip)}?token=${IPINFO_TOKEN}`, {
      signal: AbortSignal.timeout(800)
    });
    if (!r.ok) return null;
    const j = await r.json();
    const nombre = j.as_name || null;
    const datos = {
      asn: j.asn || null,
      red: nombre ? String(nombre).slice(0, 80) : null,
      esDatacenter: nombre ? NUBES.test(`${nombre} ${j.as_domain || ''}`) : null,
      // El dominio no pasa por Cloudflare (DNS en Spaceship), asi que cf-ipcountry
      // no llega: el pais sale de aqui.
      pais: j.country_code ? String(j.country_code).slice(0, 2).toUpperCase() : null
    };
    if (cacheRed.size > 50000) cacheRed.clear();
    cacheRed.set(ip, { en: Date.now(), datos });
    return datos;
  } catch {
    return null;
  }
}

async function registrarVisita(request, variantId, paso, destinoId, idioma) {
  try {
    const ua = request.headers['user-agent'] || '';
    const ip = ipDe(request);
    const huella = ip ? createHash('sha256').update(`${SAL_CLICS}:${ip}`).digest('hex') : null;
    const pais = (request.headers['cf-ipcountry'] || '').slice(0, 2).toUpperCase() || null;
    const ciudad = cabecera(request, 'cf-ipcity');
    const region = cabecera(request, 'cf-region');
    const zona = cabecera(request, 'cf-timezone');
    // De que web viene, solo el dominio (nunca la ruta: podria llevar datos de la persona).
    let referer = null;
    try { referer = request.headers['referer'] ? new URL(request.headers['referer']).hostname.slice(0, 80) : null; } catch {}
    // El idioma de verdad del movil ("en-us", "hi-in"...), no solo es/en del age
    // gate: una IP de EE. UU. con el movil en hindi suele ser una VPN.
    const lengua = String(request.headers['accept-language'] || '').split(',')[0].trim().slice(0, 8).toLowerCase() || idioma;
    const red = await redDe(ip);
    const paisFinal = pais || red?.pais || null;
    const ciudadFinal = ciudad || red?.ciudad || null;
    const regionFinal = region || red?.region || null;
    const zonaFinal = zona || red?.zona || null;
    await prisma.$executeRaw`INSERT INTO "Visita"
                   ("id", "variantId", "destinoId", "paso", "ipHash", "pais", "dispositivo", "app", "idioma", "esBot",
                    "ciudad", "region", "zonaHoraria", "asn", "red", "esDatacenter", "referer", "so", "createdAt")
                 VALUES (gen_random_uuid()::text, ${variantId}, ${destinoId}, ${paso}, ${huella}, ${paisFinal},
                         ${dispositivoDe(ua)}, ${appDe(ua)}, ${lengua}, ${!ua || UA_BOT.test(ua)},
                         ${ciudadFinal}, ${regionFinal}, ${zonaFinal}, ${red?.asn ?? null}, ${red?.red ?? null},
                         ${red?.esDatacenter ?? null}, ${referer}, ${soDe(ua)}, now())`;
  } catch (e) {
    console.error(`Visita ${variantId}: ${e.message}`);
  }
}

/**
 * Links caducados: los que llevan DIAS_SIN_CLICS dias sin un solo clic dejan de
 * funcionar (quien los abra ve "no encontrado") y Shimka Lab los borra para
 * siempre en su limpieza. Suele ser que la cuenta se cambio o que esa persona
 * ya no trabaja con nosotros.
 *
 * "Ultima actividad" = el ultimo clic, o la creacion si nunca tuvo ninguno. Los
 * clics no se apuntaban con fecha antes de INICIO_REGISTRO, asi que ningun link
 * cuenta desde antes de ese dia: si no, todos los viejos caducarian de golpe.
 */
const DIAS_SIN_CLICS = Number(process.env.LINKS_DIAS_SIN_CLICS || 21);
const INICIO_REGISTRO = new Date('2026-11-21T00:00:00Z');

function caducado(variant) {
  const ultima = Math.max(
    new Date(variant.createdAt).getTime(),
    variant.lastClickAt ? new Date(variant.lastClickAt).getTime() : 0,
    INICIO_REGISTRO.getTime()
  );
  return Date.now() - ultima > DIAS_SIN_CLICS * 24 * 3600 * 1000;
}

/** La IP real del visitante: la de Cloudflare si viene por el worker. */
function ipDe(request) {
  return request.headers['cf-connecting-ip'] || request.ip || '';
}

function registrarClicUnico(request, variantId) {
  const ip = ipDe(request);
  if (!ip) return;
  const huella = createHash('sha256').update(`${SAL_CLICS}:${ip}`).digest('hex');
  const pais = (request.headers['cf-ipcountry'] || '').slice(0, 2) || null;
  prisma
    .$executeRaw`INSERT INTO "ClickUnico" ("id", "variantId", "ipHash", "pais", "createdAt")
                 VALUES (gen_random_uuid()::text, ${variantId}, ${huella}, ${pais}, now())
                 ON CONFLICT ("variantId", "ipHash") DO NOTHING`
    .catch((e) => console.error(`ClickUnico ${variantId}: ${e.message}`));
}

// Bot detection desactivado temporalmente - solo queda JWT auth para admin

// === AGE GATE ROUTES ===

// Servir el age-gate suelto (por si se enlaza directo)
app.get('/age-gate.html', (request, response) => {
  response
    .header('Content-Type', 'text/html; charset=utf-8')
    .send(AGE_GATE[idiomaDe(request)]);
});

// Get destination para age-gate - devuelve el link original
app.get('/api/get-destination', async (request, response) => {
  const slug = request.query.slug;
  if (!slug) {
    return response.status(400).json({ error: 'Missing slug' });
  }

  const variant = await prisma.linkVariant.findUnique({
    where: { slug },
    include: { influencer: true }
  });

  // Apagado, archivado o caducado: igual que si no existiera.
  if (!variant || !variant.isActive || variant.archivedAt || caducado(variant)) {
    return response.json({ destination: null });
  }

  // Enviar al destino del enlace (o al de su ficha si no tiene uno propio)
  const { url: destination } = await destinoDe(variant);
  response.json({ destination });
});

/**
 * El recorrido de un enlace, en dos pasos.
 *
 *   1. /{slug}         age gate. La MISMA pagina para todo el mundo.
 *   2. /{slug}?go=1    paso intermedio de ~1 s y salto al destino.
 *
 * Entre los dos pasos el age gate intenta salir del navegador interno de
 * Instagram al navegador del telefono. Eso se hace mirando el sistema
 * operativo (Android o iOS) para elegir el formato de enlace que cada uno
 * entiende, y nada mas: aqui NO se decide que se le ensena a quien. Quien
 * abra esta direccion recibe exactamente lo mismo, sea quien sea.
 *
 * El contador de clicks sube en el paso 2, no en el 1. Una precarga —la que
 * hacen las apps al compartir un enlace— se queda en el age gate y nunca
 * pulsa el boton, asi que ya no infla los numeros del panel.
 */
function paginaDeSalto(destino, t) {
  const dest = JSON.stringify(destino).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="${t.LANG}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<meta name="robots" content="noindex, nofollow">
<title>${t.LLEVANDO}</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{height:100%;width:100%}
  body{position:relative;display:flex;align-items:center;justify-content:center;
       background:#0a0b14;color:#fff;overflow:hidden;
       font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
       -webkit-font-smoothing:antialiased}

  /* mismo fondo que el age gate: foco indigo, rejilla y grano */
  .fondo{position:fixed;inset:0;z-index:-1;background:#0a0b14}
  .fondo-foco{position:absolute;inset:0;
       background:radial-gradient(circle 600px at 50% 180px,rgba(168,85,247,.33),transparent 70%)}
  .fondo-rejilla{position:absolute;inset:0;
       background-image:linear-gradient(to right,rgba(168,85,247,.08) 1px,transparent 1px),
                        linear-gradient(to bottom,rgba(168,85,247,.08) 1px,transparent 1px);
       background-size:22px 24px}
  #grano{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;image-rendering:pixelated}

  .c{position:relative;z-index:1;text-align:center}
  .p{width:36px;height:36px;margin:0 auto 16px;
     border:3px solid rgba(168,85,247,.25);border-top-color:#a855f7;
     border-radius:50%;animation:g .8s linear infinite;
     box-shadow:0 0 24px rgba(168,85,247,.35)}
  @keyframes g{to{transform:rotate(360deg)}}
  p{font-size:15px;color:rgba(255,255,255,.7);margin:0}
  a{color:#a855f7}

  @media (prefers-reduced-motion:reduce){
    .p{animation:none}
    #grano{display:none}
  }
</style>
</head>
<body>
<div class="fondo" aria-hidden="true">
  <div class="fondo-foco"></div>
  <div class="fondo-rejilla"></div>
  <canvas id="grano"></canvas>
</div>

<div class="c">
  <div class="p"></div>
  <p>${t.LLEVANDO}</p>
  <noscript><p><a href="${destino}">${t.CONTINUAR}</a></p></noscript>
</div>

<script>
  (function () {
    var canvas = document.getElementById('grano');
    if (!canvas) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;
    var S = 1024, alpha = 18, frame = 0, id = 0;
    canvas.width = S; canvas.height = S;
    function dibujar(){
      var img = ctx.createImageData(S, S), d = img.data;
      for (var i = 0; i < d.length; i += 4) {
        var v = Math.random() * 255; d[i]=v; d[i+1]=v; d[i+2]=v; d[i+3]=alpha;
      }
      ctx.putImageData(img, 0, 0);
    }
    function bucle(){ if (frame % 2 === 0) dibujar(); frame++; id = requestAnimationFrame(bucle); }
    bucle();
  })();

  var destino = ${dest};
  setTimeout(function () { window.location.replace(destino); }, 1000);
</script>
</body>
</html>`;
}

app.get('/:slug', async (request, response) => {
  const slug = request.params.slug;
  if (!slug) return response.status(400).json({ error: 'Missing slug' });

  const idioma = idiomaDe(request);

  const variant = await prisma.linkVariant.findUnique({
    where: { slug },
    include: { influencer: true }
  });

  // Apagado o archivado desde el panel = no redirige. Antes solo se miraba
  // que el slug existiera, asi que un enlace retirado seguia funcionando.
  if (!variant || !variant.isActive || variant.archivedAt || caducado(variant)) {
    return response.status(404).send('Link no encontrado');
  }

  const { url: destino, destinoId } = await destinoDe(variant);
  if (!destino || !destino.startsWith('http')) {
    return response.status(400).json({ error: 'Invalid destination URL' });
  }

  // Paso 2: ya ha confirmado la edad y viene del navegador del telefono.
  if (request.query.go) {
    prisma.linkVariant
      .update({ where: { id: variant.id }, data: { clickCount: { increment: 1 }, lastClickAt: new Date() } })
      .catch((e) => console.error(`clickCount ${slug}: ${e.message}`));
    registrarClicUnico(request, variant.id);
    registrarVisita(request, variant.id, 2, destinoId, idioma);

    return response
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(paginaDeSalto(destino, TEXTOS[idioma]));
  }

  // Paso 1: age gate.
  registrarVisita(request, variant.id, 1, destinoId, idioma);
  return response
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .send(AGE_GATE[idioma]);
});

// Si Redis cae, ioredis reintenta la conexion en bucle: sin listener, cada
// intento imprime el error sin control. Con el queda una linea por intento y
// el servidor sigue sirviendo enlaces.
redis.on('error', (error) => console.error(`Redis: ${error.message}`));

app.get('/health', (request, response) => {
  response.json({ status: 'ok', timestamp: new Date().toISOString(), botDetection: 'OFF' });
});

const PORT = process.env.PORT || 3000;
prepararTablas()
  .catch((e) => console.error(`Tablas nuevas: ${e.message}`))
  .then(() => app.listen(PORT))
  .then(() => console.log(`✓ Servidor en puerto ${PORT} | Bot detection: OFF | Age gate: ON | JWT: ON`))
  .catch((error) => console.error('Error:', error));
