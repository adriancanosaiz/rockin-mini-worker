# rockin-mini-worker

Un mini-worker end-to-end que sigue el patrón **`sync → store → tool`**. Trae los
repositorios de un usuario de GitHub a un almacén local SQLite (de forma
idempotente) y expone una tool de solo lectura sobre MCP para que un agente pueda
consultar lo persistido — sin tocar la red en ningún momento.

> Construido para la prueba técnica de AI Automation / Integration Engineer. El
> objetivo es un flujo pequeño, honesto y bien razonado — no uno grande.

---

## Arranque rápido (< 5 min)

**Requisitos:** Node ≥ 22 (desarrollado en Node 23, que ejecuta TypeScript de
forma nativa — sin paso de build). En macOS, instalar `better-sqlite3` necesita
las Command Line Tools de Xcode (`xcode-select --install`); los binarios
precompilados cubren Node 23, así que normalmente no hace falta compilar.

```bash
# 1. Instalar
npm install

# 2. Configurar
cp .env.example .env
#   pon un token de GitHub en GH_TOKEN (PAT clásico, el scope "public_repo" basta)
#   https://github.com/settings/tokens

# 3. Sincronizar (fetch + persistencia, idempotente)
npm run sync

# 4. Consultar el almacén
npm run tool -- getTopRepos --limit 5

# 5. Exponer la tool a un agente vía MCP (stdio)
npm run mcp

# 6. Tests
npm test
```

Eso es todo. Sin build, sin salida compilada, sin Docker.

---

## Arquitectura

```
┌──────────┐   fetch + paginar      ┌─────────┐   upsert (idempotente)   ┌────────┐
│ GitHub   │ ────────────────────► │  sync   │ ──────────────────────► │ SQLite │
│ REST API │   retry 429/5xx       │  (CLI)  │   transacción atómica   │ (store)│
└──────────┘   auth: Bearer        └─────────┘                          └────┬───┘
                                                                            │ lectura
                                                              ┌─────────────┴──────┐
                                                              │  tool / MCP server │ ◄── agente
                                                              │  getTopRepos()     │
                                                              └────────────────────┘
```

**Tres piezas deliberadamente separadas:**

| Pieza | Qué hace | Por qué separada |
|-------|----------|------------------|
| **sync** (CLI) | Página GitHub, normaliza, hace upsert en SQLite. Escribe. | Lenta, con red y rate-limit — es un job que ejecutas periódicamente (o vía cron), no en cada pregunta. |
| **store** (SQLite) | La única fuente de verdad. | Desacopla la cadencia de escritura de la de lectura. |
| **tool / MCP** (stdio) | `getTopRepos({limit?})`, **solo lectura**. | El agente consulta el almacén local en ms, nunca consume el rate-limit de la API, nunca escribe. |

> El spec pide "una tool que **consulta solo lo persistido**". Por diseño, sync
> **no** se expone como tool al agente — eso mantiene limpia la frontera
> lectura/escritura y evita que un agente dispare llamadas de red costosas.

### Estructura del proyecto

```
src/
  config.ts    validación de env (zod); loadConfig (necesita GH_TOKEN) vs loadReadonlyConfig (tool/mcp)
  types.ts     modelos de dominio (Repo, SyncSummary, GetTopReposResult) — no el payload de GitHub
  http.ts      fetchJson() con retry/backoff (reintenta 429/5xx + red; nunca 401/403/404)
  github.ts    cliente: auth Bearer, paginación por cabecera Link, normalizeRepo()
  store.ts     better-sqlite3: schema, upsertRepos (atómico + con detección de cambios), getTopRepos, lastSyncAt
  sync.ts      orquestación: paginar → normalizar → upsert → resumen estructurado
  tool.ts      getTopRepos con input validado por zod + casos vacío/stale honestos
  mcp.ts       servidor MCP (stdio) que registra getTopRepos
  index.ts     CLI: sync | mcp | tool
tests/
  http.test.ts       política de retry (reintenta 429/503/red, no 401/404; respeta Retry-After)
  github.test.ts     paginación por cabecera Link, tope MAX_PAGES, parada en página vacía
  store.test.ts      idempotencia (2º sync = todo unchanged), camino UPDATE, atomicidad, top-N
  normalize.test.ts  payload crudo → modelo de dominio (nulls, booleanos, snake→camel)
  tool.test.ts       resultados empty/ok, validación de input, defaults
```

---

## Cómo se cumple cada requisito

| Requisito | Cómo | Verificar |
|-----------|------|-----------|
| **Auth por variables de entorno** | `GH_TOKEN` leído por `loadConfig()`, enviado como `Authorization: Bearer`. | `npm run sync` falla con mensaje claro si falta. |
| **Paginación completa** | `fetchPages()` sigue la cabecera `Link: rel="next"` de GitHub hasta agotar o llegar a `MAX_PAGES`. | el log de sync muestra `pages: 2` para un usuario con >100 repos. |
| **Manejo honesto de errores** | Reintenta 429/500/502/503/504 + errores de red con backoff exponencial + jitter; respeta `Retry-After`. **Nunca reintenta** 401/403/404. | `tests/http.test.ts`. |
| **Persistencia idempotente** | `upsertRepos()` con clave el `id` numérico de GitHub (clave natural). Una fila se escribe **solo si cambió un campo seguido**; el lote entero va en una transacción. | Ejecuta `npm run sync` dos veces → el 2º reporta `0 inserted, 0 updated, N unchanged`. |
| **Resumen estructurado (gobernanza)** | `SyncSummary` reporta `fetched · inserted · updated · unchanged · skipped · errors · apiCalls · capped`. | salida de sync + tipo `SyncSummary`. |
| **Reporte del cap** | Si se alcanza `MAX_PAGES`, el resumen lleva `capped: true` y stdout avisa. | `MAX_PAGES=1 npm run sync` → se imprime aviso. |
| **Camino UPDATE reproducible** | Ver más abajo. | `updated: 1` tras mutar una fila. |
| **Input de la tool validado** | `zod`: `limit` es entero 1–50, por defecto 10. Basura → error claro. | `npm run tool -- getTopRepos --limit 999` → rechazado. |
| **Output JSON acotado** | `getTopRepos` devuelve una forma fija: `{status, lastSyncAt, count, repos:[{name,fullName,stars,forks,language,pushedAt,htmlUrl}]}`. | `npm run tool`. |
| **`lastSyncAt`** | Guardado en `sync_meta`, devuelto en cada llamada con `status:"ok"`. | salida de la tool. |
| **Caso vacío honesto** | Sin sync aún → `{status:"empty", message:"...run sync...", repos:[]}`. | `rm -rf data && npm run tool`. |

### Demostrar el camino UPDATE

```bash
npm run sync                                       # N inserted, 0 updated, 0 unchanged
node -e "const D=require('better-sqlite3');const db=new D('./data/repos.db');\
const r=db.prepare('SELECT id FROM repos ORDER BY id LIMIT 1').get();\
db.prepare('UPDATE repos SET stars=999999 WHERE id=?').run(r.id);console.log('mutado',r.id)"
npm run sync                                       # 0 inserted, 1 updated, N-1 unchanged
```

El segundo sync detecta que una fila difiere de GitHub y la reescribe; el resto
queda intacto.

---

## Decisiones y trade-offs

**¿Por qué repos de GitHub?** Reproducible con cualquier token, sin PII (commits
e issues llevan emails), paginación real vía cabecera `Link`, y rate-limits
observables. El `id` es una clave natural limpia; `stargazers_count` da una
métrica obvia para "top".

**¿Por qué `better-sqlite3` y no JSON o `node:sqlite`?** Una transacción da
atomicidad / crash-safety casi gratis — justo lo que necesita la idempotencia. Un
fichero JSON requeriría temp+rename y es donde se cuelan bugs sutiles.
`node:sqlite` existe pero sigue siendo experimental en Node 23 y necesita un
flag; `better-sqlite3` es maduro, síncrono (sin ruido async) y tiene binarios
precompilados para Node 23.

**¿Por qué TypeScript nativo de Node (sin build)?** Node 22+ elimina los tipos
TypeScript en runtime. Eso quita `tsx`, `ts-node`, un paso de compilación y
source maps — menos partes móviles. Trade-off: solo se permite sintaxis TS
"erasable" (no parameter properties como `constructor(public x)`), restricción
que cumplimos.

**¿Por qué inyectar `fetch` en los tests?** Tests de retry deterministas sin tocar
la red ni levantar un mock server. El mismo objeto de política alimenta los stubs
de test y producción.

**¿Por qué un JSON schema escrito a mano para el input de la tool?** El schema
es un único entero opcional. Derivarlo de zod añadiría una dependencia
`zod-to-json-schema` sin beneficio real aquí.

**¿Por qué separar `loadConfig` y `loadReadonlyConfig`?** La ruta tool/MCP nunca
llama a GitHub, así que no debería requerir `GH_TOKEN`. Obligar a tenerlo
haría el servidor MCP inutilizable en una máquina que solo quiere leer el
almacén.

---

## Gobernanza

El spec señala seguridad, privacidad y coste como un eje de primera clase. Aquí
está el estado honesto de este proyecto en cada uno:

- **Secretos y scopes (mínimo privilegio).** `GH_TOKEN` vive solo en `.env`
  (ignorado por git, nunca commiteado) y se lee vía `--env-file` nativo de Node.
  Un PAT clásico con el scope `public_repo` es suficiente — sin `repo` (privado),
  sin `delete_repo`, sin scopes de admin. La ruta de lectura (tool/MCP) no lee el
  token en absoluto (`loadReadonlyConfig`).
- **PII.** Los repositorios no exponen datos personales más allá de lo ya público
  en un perfil de GitHub (nombres de repo, estrellas, lenguaje principal).
  Elegimos repositorios frente a commits/issues precisamente para no capturar
  emails ni identidades de autores. Ningún dato personal se almacena ni devuelve.
- **Coste controlado / etiqueta de rate-limit.** La fuente se pagina
  (`per_page=100`), con tope `MAX_PAGES` (por defecto 50 → máx 5000 repos por
  ejecución). Los reintentos están acotados (`MAX_RETRIES=5`) con backoff
  exponencial + jitter y respetan `Retry-After`. El sync reporta `apiCalls`
  (respuestas HTTP totales, incluidos reintentos) para que el coste sea
  auditable por ejecución. La tool/MCP nunca llama a la API, así que las
  consultas del agente son gratis e ilimitadas.
- **Auditoría.** Cada ejecución emite JSON estructurado a stderr (por página, por
  reintento, y una línea `sync.done` con el `SyncSummary` completo). Los
  contadores de upsert (`inserted/updated/unchanged`) hacen visible y
  reproducible cada cambio de estado.
- **Fallback / salida.** 401/403/404 fallan inmediatamente (sin reintentos a
  ciegas). Un error a nivel de página aborta la ejecución entera en lugar de
  persistir estado parcial — la transacción es atómica, así que el almacén
  refleja o un sync completo o el estado previo bueno. `capped: true` en el
  resumen señala cuando la fuente tenía más datos de los que obtuvimos.

---

## Qué haría con más tiempo

- **Sync incremental con watermark** (cursor de `updated_at`) para evitar
  re-fetchear repos sin cambios en cada ejecución. Omitido ahora porque el
  re-sync completo es barato a este volumen; importaría a miles de repos.
- **Upserts en streaming por página** en lugar de bufferear toda la ejecución en
  memoria — relevante si escalamos a orgs grandes (p. ej. `microsoft`).
- **Transporte MCP HTTP/SSE** para agentes remotos / alojados, con auth en el
  transporte. Stdio es lo correcto para clientes locales hoy.
- **Output schema de la tool** — el SDK permite declarar un `outputSchema` para
  que el agente conozca la forma exacta de la respuesta; útil para clientes más
  estrictos.
- **CI** (GitHub Actions): typecheck + tests en cada push, y un smoke test
  nocturno de sync contra un fixture.
- **Observabilidad**: logs estructurados → un sink (OTel/Loki) y un `/healthz`
  sobre el último `lastSyncAt` para alertar de datos stale.

---

## Conectar la tool a un cliente MCP

Hay dos formas fáciles de invocar la tool desde un cliente MCP. Ambas prueban lo
mismo — un agente externo descubre y llama a `getTopRepos`.

### Opción A — MCP Inspector (sin instalación, la más rápida)

El Inspector es una GUI de desarrollo que habla el protocolo MCP con tu servidor.
Se lanza con `npx`, así que nada que instalar permanentemente. Fija la versión
`0.14.0`, que es estable; algunas versiones más nuevas tienen un desajuste del
endpoint `/register` entre versiones de Node.

```bash
npx @modelcontextprotocol/inspector@0.14.0 node --env-file=.env --no-warnings src/index.ts mcp
```

1. Imprime una URL local (p. ej. `http://localhost:5173/...`) — ábrela.
2. Si el formulario viene vacío, rellénalo a mano:
   - **Transport Type:** `STDIO`
   - **Command:** `node`
   - **Arguments:** `--env-file=.env --no-warnings src/index.ts mcp`
3. Pulsa **Connect**.
4. Ve a **Tools** → verás `getTopRepos`.
5. Selecciónalo, pasa `{ "limit": 5 }`, pulsa **Run Tool**.
6. El panel de respuesta muestra el JSON con los 5 repos top + `lastSyncAt`.

> Necesita un almacén poblado: ejecuta `npm run sync` antes, o recibirás
> `status: "empty"` (que es el caso vacío honesto por diseño).

### Opción B — Claude Desktop

Añade a `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "rockin-mini-worker": {
      "command": "node",
      "args": ["--env-file=.env", "--no-warnings", "src/index.ts", "mcp"],
      "cwd": "/ruta/absoluta/a/rokin-prueba-tecnica"
    }
  }
}
```

Luego pregunta a Claude: *"¿Cuáles son los 5 repos con más estrellas del usuario
sincronizado?"* — llamará a `getTopRepos` y responderá desde el almacén local.

---

## Scripts npm

| Script | Acción |
|--------|--------|
| `npm run sync` | Fetch + persistir repos desde GitHub (idempotente). |
| `npm run mcp` | Arrancar el servidor MCP por stdio. |
| `npm run tool -- getTopRepos --limit 5` | Ejecutar `getTopRepos` en local e imprimir JSON (limit 1–50). |
| `npm test` | Ejecutar todos los tests (`node:test`). |

---

## Tiempo dedicado

Aproximadamente **6–7 horas** de trabajo centrado: ~1h de scoping/lectura del
spec y elección de stack, ~3h de implementación (http/github/store/sync/tool/mcp
+ tests), ~1h verificando end-to-end contra la API real y endureciendo
(semántica de retry, `capped`, `apiCalls`), y ~1–1.5h en documentación y las
secciones de gobernanza/decisiones. Nota honesta: la IA comprimió el tecleo,
pero las decisiones de arquitectura, los recortes de alcance y la verificación
fueron manuales.
