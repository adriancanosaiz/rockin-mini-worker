# AI_USAGE

Cómo se usó la IA en este proyecto y — más importante — qué fue juicio
genuinamente humano.

## Resumen

La IA aceleró el **tecleo** (boilerplate, casos de test, prosa de docs). Las
**decisiones** — qué construir, qué recortar, cuál es la clave natural, por qué
sync no es una tool — fueron mías. Aquí la IA es la máquina de escribir, no la
arquitecta.

## Qué hizo la IA

- **Scaffolding inicial**: generó `package.json`, `tsconfig.json` y la estructura
  básica de ficheros a partir de la arquitectura que le describí.
- **Casos de test**: escribió la mayor parte de `tests/*.test.ts` (la matriz de
  retry, las aserciones de idempotencia, los casos límite de normalización) a
  partir de un spec que le di.
- **Boilerplate**: los esquemas zod, el objeto JSON-schema para el input de la
  tool, el parser de flags del CLI, y la prosa del README.
- **Arreglos mecánicos**: al revisar cazó un par de problemas — p. ej. el
  type-stripping de Node 23 rechaza las *parameter properties* de TypeScript
  (`constructor(public x)`), que refactoricé a campos explícitos; y un `require()`
  que no funciona en ESM, sustituido por un `import`.

## Qué fue humano (la parte que de verdad importa)

Estas son las decisiones que la IA **no** tomó. Las tomé yo, y estoy dispuesto a
defenderlas en la revisión:

1. **Elección de fuente y entidad.** GitHub + repositorios, no Shopify/commits.
   Razonamiento: reproducible con cualquier token, sin PII, paginación real vía
   `Link`, y una clave natural limpia (`id`) + métrica obvia
   (`stargazers_count`).
2. **`better-sqlite3` frente a JSON / `node:sqlite`.** JSON necesitaría temp+rename
   y es donde se esconden los bugs de idempotencia; `node:sqlite` sigue marcado
   como experimental en Node 23. Una transacción = atomicidad gratis.
3. **TypeScript nativo de Node, sin build.** Elección consciente de apoyarse en
   el type-stripping de Node 23 y soltar `tsx`/`ts-node`/`dotenv`/`axios`.
   Trade-off aceptado: solo se permite sintaxis TS "erasable".
4. **Sync es un job CLI, no una tool MCP.** El spec dice que la tool debe
   *consultar solo lo persistido*. Exponer sync al agente difuminaría la frontera
   lectura/escritura y dejaría al agente disparar llamadas de red con rate-limit.
   Mantenidas separadas a propósito.
5. **Idempotencia vía detección de cambios, no upsert ciego.** `INSERT … ON
   CONFLICT DO UPDATE` sería correcto pero silencioso. Comparar campos antes
   permite que el resumen distinga `inserted / updated / unchanged`, que es lo que
   hace la idempotencia *visible* y el camino UPDATE demostrable.
6. **`loadConfig` vs `loadReadonlyConfig`.** La ruta tool/MCP no necesita
   `GH_TOKEN`; exigirlo haría el almacén ilegible en una máquina de solo
   consulta. Separadas deliberadamente.
7. **Recortes de alcance.** Sin watermark de sync incremental, sin transporte
   HTTP/SSE, sin ORM. Cada uno está documentado en el README con su razón, no
   omitidos en silencio.
8. **Verificación de cada claim.** Corrí el sync real tres veces (insertar →
   idempotente → UPDATE forzado) y handshake del servidor MCP end-to-end. Nada
   aquí es "debería funcionar" — funcionó.

## Cómo trabajé con la IA

- Describí primero la arquitectura y las restricciones, y luego dejé que la IA
  generara código contra ese spec.
- Revisé cada fichero generado antes de quedármelo, y rechacé/refactoricé donde
  se pasaba (p. ej. propuso dos implementaciones paralelas de paginación; las
  colapsé en una).
- Los tests se escribieron a la par que el código, no después, y se ejecutaron
  constantemente.
