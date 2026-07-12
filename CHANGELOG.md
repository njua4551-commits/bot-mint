# SNIPER ULTRA FUSION v3.1 — HOTFIX Robinhood Chain + Free Mints
==========================================================

## 🔧 Fixes v3.1 (12-Jul-2026)

### ✅ OpenSea API migrado a v2 (público)
- El endpoint v1 `/api/v1/collection/{slug}` está deprecado y ya no devuelve
  `primary_asset_contracts` para colecciones nuevas (Robinhood Chain, etc.).
  Por eso la colección `miniz-forgs-on-robinhood` daba `contract=0x00...00`.
- Migrado a **v2 `/api/v2/collections/{slug}`** que sí devuelve
  `contracts[].address` y `contracts[].chain`.
- v2 funciona **sin API key** para lecturas de colección → ahora siempre se usa.

### ✅ Auto-reconexión de red por chain de OpenSea
- Si el usuario está en Monad y pega una URL de una colección de Robinhood,
  el server ahora detecta `chain: "robinhood"` y reconecta al RPC correcto
  ANTES de intentar el mint. Elimina el error "sin fondos suficientes"
  causado por mirar el balance en la red equivocada.

### ✅ Rechazo de contrato cero
- Antes: si el scraper fallaba, `params.contract` quedaba en null o
  `0x0000...0000` y aún así intentaba mintear.
- Ahora: `MintEngine` valida explícitamente `!= 0x0000...0000` **y**
  verifica que haya bytecode (`provider.getCode`) en la dirección
  antes de simular. Termina limpio con un mensaje claro.

### ✅ Cálculo real de gas para NFTs gratuitos
- Antes: el filtro de balance exigía `price*qty + 0.01 ETH` fijo.
  En Robinhood Chain / L2 el gas cuesta centavos → wallets con 0.001 ETH
  eran marcadas como "sin fondos" injustamente.
- Ahora: se calcula `gasLimit * maxFeePerGas` real de la red.
  Wallets con balance suficiente para el gas real pasan aunque tengan
  poquito saldo (ideal para free mints).

### ✅ Modo INSTANT ignora filtro de balance
- Si el modo es `instant` y todas las wallets quedaron filtradas por balance,
  ahora se fuerza el ataque igual (el usuario asume responsabilidad).

### ✅ Fix ethers v6: priority > maxFee
- `computeGasConfig` ahora garantiza `maxPriorityFeePerGas <= maxFeePerGas`
  para evitar el `INVALID_ARGUMENT` que lanza ethers v6.

---

# SNIPER ULTRA FUSION v3.0 — Fusion Changelog

Bot resultante de fusionar `sniper-ultra` (panel HTML) + `monad-nft-sniper`
(backend Node.js), quedando con lo mejor de cada uno.

---

## ✅ Qué se conserva de `sniper-ultra` (frontend)

- **Panel visual de 3 columnas** (redes / mint / terminal) — mucho mejor
  UX que la CLI de inquirer.
- **11 redes** con Chain IDs verificados (Monad 143, Robinhood 4663, etc.).
- **Cifrado AES-GCM + PBKDF2** (150k iter) para wallets en `localStorage`.
- **4 modos + gráfico de tarjetas seleccionables** (monitor / informativo
  / ultra-fast / instant).
- **Notificaciones del navegador + sonido** al detectar mint disponible.
- **Boost dinámico de gas** en Instant basado en `feeData`.
- **Simulación exhaustiva** con 9 variantes de ABI antes de enviar TX.
- **Reintentos con backoff exponencial** (máx 3 intentos).
- **Advanced Box** para allowlist/signature/proof/limit/timestamp.
- **Detección de plataforma** (OpenSea, MagicEden, Blur, Mint.fun, etc.).

## ✅ Qué se conserva de `monad-nft-sniper` (backend)

- **Backend Node.js real** → sin CORS, sin proxies CORS públicos frágiles.
- **Mirror Mint** con mempool (WS) + fallback Transfer.
- **OpenSea Enhanced API** con Seaport orders.
- **Simulación con `checkMintActive`** antes de gastar gas.
- **PayloadBuilder adaptativo** (7 patrones) incorporado en `simulateMint`.
- **Verificación de balance previa al mint** para no desperdiciar gas.
- **Multi-chain con gas config por red**.

## 🚀 Mejoras nuevas (no estaban en ninguno)

- **Rotación de IP REAL** de proxies (undici + `https-proxy-agent` /
  `socks-proxy-agent`). El bot HTML solo mostraba los proxies pero no los
  aplicaba (limitación del navegador).
- **Server-Sent Events (SSE)** para logs y eventos EN VIVO desde el server
  al panel — reemplaza al log local.
- **API REST completa** (`/api/networks`, `/api/wallets`, `/api/proxies`,
  `/api/scrape`, `/api/mint`, `/api/stop`, `/api/status`, `/api/stream`).
- **Modo Mirror integrado al panel** (antes solo estaba en CLI).
- **Broadcast de eventos estructurados** (`monitor`, `tx-sent`,
  `tx-confirmed`, `run-complete`) para que el panel refleje estado.
- **CLI alternativa** (`npm run cli`) que reutiliza el mismo engine.
- **Scraping desde el backend con axios + User-Agent realista** — sin
  las 3 pasadas por proxies CORS del panel HTML.
- **Timeouts uniformes** de RPC (8s) y de `tx.wait()` (30s).

## 🐛 Bugs corregidos respecto a los bots originales

1. **Chain ID de Monad** era `41454` en `monad-nft-sniper` → corregido a
   `143` (oficial).
2. **`maxPriorityFee` vs `maxPriorityFeePerGas`** en `sniper-ultra`:
   el nombre estaba mal en la config → todas las tx fallaban cuando el
   RPC no devolvía `feeData`.
3. **RPC de Robinhood inventado** en `sniper-ultra` → cambiado al oficial.
4. **`loadSettings()` nunca se llamaba** en `sniper-ultra` → ahora sí.
5. **`manualPrice` inexistente** en el HTML del `sniper-ultra` → agregado
   como input real.
6. **Sin timeout en `provider.getNetwork()`** → colgaba la UI si el RPC
   moría → 8s hard timeout.
7. **Wallets solo desde `.env`** en `monad-nft-sniper` → ahora se cargan
   desde el panel visual (o `.env` en CLI).
8. **Ejecución secuencial** en `monad-nft-sniper` → ahora paralela hasta
   15 wallets simultáneas.

## 📦 Limitaciones (por diseño)

- Los **RPC públicos tienen rate limit**. Para competir en mints
  competitivos se recomienda un RPC dedicado (Alchemy/Infura/Ankr) + su
  endpoint WebSocket para Mirror Mint rápido.
- **Mirror Mint sin WS**: cae al fallback Transfer confirmado (más lento).
- **Wallets nunca se guardan en el servidor**: cerrar el server las
  descarga de memoria. Usá el cifrado local (💾) para no reingresarlas.
