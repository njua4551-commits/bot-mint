# Mint en redes EVM y pruebas en Monad Testnet

## Acceso por wallet · revisión del 28 de diciembre de 2026

En ERC-721 de mint directo, probá primero **Simular** con la dirección pública y la cantidad exacta.
Una consulta positiva solo habilita la simulación. La ejecución vuelve a comprobar el acceso y el cupo.
El bot distingue rechazo, cupo insuficiente, prueba mal formada, credencial faltante y consulta sin verificar.
Una prueba manual corresponde a una sola wallet. En lotes con proveedor de credenciales se consulta
cada dirección de nuevo. Si una falla, queda fuera. Espejo no admite URL ni credenciales.
Con prueba Merkle se exige `verifyProof(address,bytes32[])` o su variante de argumentos invertidos.
`canMint(address,uint256)` es otra consulta admitida para acceso directo. La primera consulta
compatible no demuestra que se cumplan todas las condiciones: la simulación exacta sigue siendo obligatoria.

### Contratos y actividad observada (lectura pública)

[OpenSea](https://github.com/ProjectOpenSea/seadrop/blob/main/docs/Deployments.md) identifica
`0x00005EA00Ac477B1030CE78506496e8C2dE24bf5` como distribuidor SeaDrop v1. **No pegarlo como colección**.
Muestras de llamadas existentes; no acreditan una fase todavía abierta, seguridad o elegibilidad actual:

| Red | Colección o referencia | Ruta observada |
|---|---|---|
| Ethereum | `0x90c2d7f8c62b1035da17fa5bb6f6323de64505b4` | [mintSigned](https://etherscan.io/tx/0x4eb0c03d2ec7a97b9a27840b7560e82477ff7bdc6f7bc611f490445caa24c77f) |
| Base | `0x5f4ae72a258f5954d6603475785a79ef8cd1ba8d` | [mintPublic](https://basescan.org/tx/0x5aca6d26a030dda17cf6d78153847893e569af50aaa52e1ecfd0fd6350c55c05) |
| Polygon | `0x646017284c01e899cffc7031b48f6318b9f7a83b` | [mintPublic](https://polygonscan.com/tx/0xbc29b90c2b7d49958cc2e0318b1311e45ecd2755352903ea9e03976016e2fb17) |
| Monad | `0xd600ef4fc2a6b69fb311c0d5a358d9858a3dc914` | [mintPublic](https://monadscan.com/tx/0xe0a302489da0da9f3787b9f368b28e5deae94953d20adbba79e763c55ff8253a) |
| Arbitrum One | [ABI del distribuidor en Sourcify](https://sourcify.dev/server/v2/contract/42161/0x00005EA00Ac477B1030CE78506496e8C2dE24bf5?fields=abi) | Lista, firma, tenencia y pública; sin comprobar una colección activa |

[SeaDrop](https://github.com/ProjectOpenSea/seadrop/blob/main/src/SeaDrop.sol) separa lista Merkle,
firma autorizada, tenencia de otro NFT y venta pública. En [thirdweb Drop](https://github.com/thirdweb-dev/contracts/blob/main/contracts/extension/Drop.sol)
la prueba puede cambiar precio y cupo; una prueba incorrecta puede dejar vigentes las condiciones públicas.
Ante ausencia de `mintPrice`, el motor busca indicios (`getMintStats` o `getActiveClaimConditionId`)
y bloquea el mint directo. Dirección y código verificado
no sustituyen las credenciales oficiales. No se comprueba identidad fuera de cadena ni se generan permisos.
Antes de operar fondos se requiere revisión especializada y prueba de la colección y fase concretas.

### Encontrar la colección desde un enlace en el panel

Conectá la red prevista, pulsá **Usar URL**, pegá el enlace público y elegí **Analizar**.
El panel reconoce dominios de OpenSea, thirdweb, Manifold, Zora y Magic Eden. Busca primero
red y dirección en la ruta. En OpenSea `/collection/slug` consulta primero la API oficial
con la configuración existente y presenta los contratos de la red elegida. Si la API falla
o se trata de otra página sin dirección, el servidor consulta directamente
el HTML o JSON público por HTTPS (sin cookies, wallet, proxy, parámetros, fragmentos ni
redirecciones). El sitio puede ver la IP de salida. No uses enlaces de invitación privados.

Se buscan campos de contrato y enlaces de exploradores conocidos. Si no aparece la red,
se indica que la elegiste vos. Ante redes contradictorias, más de ocho candidatos o una
comprobación ERC-721 fallida, revisá la fuente oficial. Las páginas que requieren JavaScript,
sesión, parámetros o una API privada pueden no dar resultados. No se intenta eludir controles.

Compará la dirección completa con la fuente oficial y seleccioná la correcta incluso si solo hay
una. Se quita la URL y se reinician credenciales de fase y precio máximo. Se activa simulación;
no se inicia una compra. ERC-721 no certifica autenticidad ni permisos. Este flujo es del panel
en redes de producción predefinidas. `/api/scrape` y `/api/mint` con URL requieren una única
coincidencia verificada; ya no extraen firmas, pruebas ni parámetros de fase de páginas externas.
Para permisos individuales, configurá `backend.custom_endpoint` de confianza (HTTPS) y marcá
«Consultar permisos por wallet». Esto comparte las direcciones públicas con esa API incluso en simulación.
Se pide un permiso fresco por dirección; un error o permiso ausente excluye esa wallet. Sin
redirecciones. No se combina con firmas o pruebas manuales, espejo ni la prueba Monad.
Clientes anteriores con URL y API configurada pueden desactivarlo con `manual.individualAccess: false`.
La detección automática de fuentes internas desde páginas externas queda desactivada en el mint web.

### SeaDrop v1 por contrato

En Ethereum, Base, Polygon, Arbitrum One y Monad, elegí **Simular** e indicá la colección,
tu dirección pública, cantidad y precio máximo. Si no existe `mintPrice()` y responde
[`getMintStats`](https://github.com/ProjectOpenSea/seadrop/blob/main/src/ERC721SeaDrop.sol),
el bot consulta el distribuidor estándar de OpenSea. Verifica presencia de código, horario del
último bloque, precio, suministro, cupo por wallet y un único destinatario de comisión permitido.
Relee la configuración antes de simular `mintPublic` y estima el gas sobre el distribuidor.
El destinatario es el pagador. Para enviar desde el panel se exige elegir **Permitir mint público**, indicar presupuesto y usar el contrato directo. El código del distribuidor debe coincidir con la huella registrada para la red. Esta comprobación no certifica la colección. Probado sin transacciones reales.

Si hay raíz Merkle, firmantes o colecciones de acceso configuradas, el registro indica cuáles
y detiene la ruta pública aunque pudiera estar abierta. Su configuración no demuestra que la
wallet esté incluida ni que esas fases sigan activas. Una simulación sin reversión tampoco
certifica el código, la seguridad o la entrega futura. Pruebas locales con contratos simulados.

### thirdweb Drop por contrato

Usá **Simular** con la dirección del ERC-721, tu dirección pública, cantidad y precio máximo.
El adaptador lee la fase activa del [formato multifase](https://github.com/thirdweb-dev/contracts/blob/main/contracts/extension/interface/IClaimCondition.sol)
y consulta `verifyClaim` con el mismo destinatario, cantidad, moneda, precio y prueba que usa al simular
[`claim`](https://github.com/thirdweb-dev/contracts/blob/main/contracts/extension/interface/IDrop.sol).
Si existe raíz Merkle, ingresá la prueba oficial y el límite exacto de la hoja para una sola wallet.
Exige `isOverride=true` incluso cuando el contrato permitiría comprar por la vía pública.
Sin raíz solo admite fase pública sin credenciales. Si cambia la fase, el suministro u otra condición
comprobada durante la simulación se descarta el resultado.

Solo moneda nativa y precio heredado de la fase (hoja con precio `MaxUint256` y moneda `ZeroAddress`).
Quedan fuera las pruebas vacías con raíz activa, descuentos personalizados, ERC-20, firmas,
datos adicionales y espera de fases futuras. El envío exige fase pública sin raíz y autorización expresa igual que SeaDrop. Verificación local con respuestas ABI
simuladas; no garantiza disponibilidad ni identidad del contrato. El chequeo manual de whitelist
por separado no simula `claim`.

La versión local se probó sin red. El [contrato de prueba](contracts/README.md)
todavía no tiene dirección en Monad. No se necesita una clave para comprobar la lista.

## Cambiar de red sin editar archivos

1. Abrí **Conexiones → Red EVM**. El panel ofrece 18 configuraciones, entre
   ellas Ethereum, Base, Arbitrum, OP, Polygon, BNB Chain, Avalanche y Monad.
   Incluye Ethereum Sepolia, Base Sepolia, Arbitrum Sepolia, OP Sepolia,
   Amoy, Fuji y Monad Testnet. Cada una tiene su propio Chain ID. Para cambiar
   solo el proveedor de una red conocida, elegila y escribí el RPC opcional.
2. Si la red no figura, elegí **Otra red EVM** e indicá su Chain ID decimal,
   símbolo nativo y RPC HTTPS (HTTP solo en localhost). Usá redes de **18
   decimales nativos**: ni el símbolo ni los decimales se deducen de `eth_chainId`.
   El símbolo es una etiqueta. El RPC personalizado no se guarda en las preferencias
   del navegador. Hay que volver a conectarlo tras reiniciar el servidor.
3. Pulsá **Conectar**. El backend comprueba el Chain ID que devuelve el proveedor.
   Si falla, sigue activa la red anterior. Al cambiar de red se descartan el
   contrato, URL, pruebas, direcciones de simulación y límites anteriores. Las
   wallets cargadas siguen disponibles, con la simulación activada.
4. Pegá el contrato de esa red, direcciones públicas y máximo por NFT.
   **Automático** simula el estado actual; **Vigilar** espera la apertura y
   simula una vez. Para ambas operaciones con direcciones públicas dejá la URL
   vacía. Las redes personalizadas solo admiten la dirección del contrato.

`POST /api/network/connect` admite por ejemplo `{"key":"base"}` o
`{"key":"custom","chainId":100,"currency":"xDAI","rpc":"https://rpc.invalid"}`.
La URL del ejemplo es ficticia. `POST /api/mint` requiere el `chainId` activo.
La CLI también permite elegir una red personalizada.

**Compatibilidad:** fuera de 10143 se comprueba la interfaz ERC-721 mediante
ERC-165. El bot requiere un contrato compatible con su ABI: `mintPrice()`,
un indicador de apertura como `saleActive()`, autorización comprobable como
`isWhitelisted(address)` y un método de mint admitido. Si existe `maxPerWallet()`,
se requiere `mintedBy(address)`. No se presupone que un mint sea público si falta
la verificación. El informe marca los perfiles externos para revisión incluso si
simulan bien. Una interfaz declarada no certifica que el contrato sea legítimo.
En 10143, **Aperturas** sigue siendo específico de `WhitelistTestNFT`. Solana,
Bitcoin, Sui y TON tienen formatos distintos y requieren motores propios.

Se admiten gas EIP-1559 y, fuera de 10143, gas clásico cuando no hay tarifas
EIP-1559 y el bloque más reciente confirma `baseFeePerGas: null`. El perfil
personalizado limita cada transacción a 250 000 unidades y 10 gwei. Un RPC
incompleto o un coste superior al límite puede impedir la operación. En redes
con cargos separados, por ejemplo publicación de datos en L1, esos importes
no se incluyen en la simulación, presupuesto ni cálculo del margen.

## Verificación local reproducible

Para firmar y conciliar en Linux se necesita `flock` de util-linux y un
directorio local con soporte de enlaces físicos. Sin bloqueo, la firma se
cancela. `npm test` incluye un proceso de prueba interrumpido con SIGKILL
antes y después de reservar el hash, y un lote de 100 direcciones ficticias
con desconexión, saturación y suministro limitado. Las consultas iniciales
van en grupos de hasta 10 wallets. Durante la ejecución adaptativa se reduce
a la mitad el lote siguiente tras errores o pendientes, sin repetir el anterior.

Con Node 26.13.1 y las dependencias del `package-lock.json`:

```sh
npm ci --ignore-scripts
npm run compile
npm test
```

`npm ci` puede necesitar descargar paquetes. La compilación y las pruebas usan
archivos locales. `test/whitelist.test.js` ejecuta el código compilado en EthereumJS
VM con identificador 10143. Los saldos, las tarifas y los nonces del proveedor
son simulados; la firma se reemplaza por un índice de un byte. Se verifican los
eventos que emite el contrato. No se arranca el bot ni se abre un RPC.
`test/multichain.test.js` usa respuestas RPC simuladas y ABI real para probar
selección de red, vigilancia, contratos incompatibles, ambos modelos de gas
y presupuesto al wei. No valida la disponibilidad de los proveedores públicos.

## Cuando exista el contrato

1. En el panel elegí **Monad Testnet (10143)**. **Monad Mainnet (143)** es otra red.
2. En **Mint → Direcciones públicas**, pegá las direcciones de
   prueba, una por línea. Este campo excluye las wallets con firma y bloquea el envío.
3. En **Automático**, dejá la URL vacía, pegá el contrato y pulsá **Simular mint**.
   La cantidad por defecto es 1. El máximo por NFT es 0: solo admite mint gratuito.
   Para un precio distinto usá un máximo explícito en MON, sin incluir gas.
4. Con la venta cerrada o pausada se consulta el permiso y el cupo sin afirmar
   que se podría ejecutar el mint. Con la venta abierta se comprueba además el
   suministro, la simulación, el gas estimado y el saldo. Una wallet autorizada
   sin saldo para gas puede fallar incluso si el NFT es gratuito.

En Automático la simulación lee el estado actual y termina. Para esperar
elegí **Vigilar**: sin URL ni firma, con **Detener** y hasta
360 consultas espaciadas 5 segundos más la latencia y las esperas por fallos.
Al abrirse la venta se intenta una sola simulación del lote. El backend sigue
vigilando si se recarga el panel. El modo Monitor con envío es distinto.

## Aperturas, riesgo e historial local

- **Aperturas** mira 100 bloques en Monad Testnet y 10 en las demás EVM.
  Busca `SaleStatusChanged(true)` y, fuera de 10143, emisiones `Transfer` desde cero.
  Comprueba hasta 10 contratos, precio, suministro y estado de la fase.
  La actividad puede pertenecer a colecciones falsas. Verificá la dirección oficial
  y simulá los permisos por wallet. Si no hay coincidencias, repite cada 20 s
  mientras se mantenga abierto el diálogo. No es un índice de todo el mercado:
  depende de `eth_getLogs`, de la ventana de bloques y del perfil local. Elegir
  un resultado deja el máximo por NFT en cero y activa la simulación.
- **Ver informe** distingue bloqueo, revisión y simulación correcta. Indica
  qué pudo comprobarse, poderes del propietario del contrato conocido, motivos
  por wallet y límites de coste. Un perfil desconocido requiere revisión; no
  equivale a una auditoría de terceros ni una valoración del NFT.
- **Actividad → Historial** conserva hasta 100 informes del panel/API en
  `.mint-paper/history.json` fuera de Git y del directorio público. Incluye
  red, contrato público, hora, cantidad, importes en wei y wallets abreviadas.
  Se excluyen claves, calldata, URL, firmas y errores RPC sin filtrar.
  Los resultados no sustituyen el registro de transacciones pendientes.
- El coste se calcula sobre las wallets simuladas con éxito. El gas estimado
  multiplica las unidades estimadas por la tarifa máxima; el máximo usa el
  límite de unidades. El equilibrio por NFT redondea hacia arriba al wei.
  **Calcular** vuelve a evaluar el lote guardado sin RPC: reventa neta por NFT
  (descontá comisiones y gastos de salida) × NFT simulados − máximo con gas.
  Es un escenario hipotético, no un precio de mercado, una ganancia realizada
  ni una repetición del estado histórico de la cadena.
- Para enviar por panel/API se exige además `manual.budget` positivo en la
  moneda de la red. Se divide entre las wallets elegibles antes de firmar;
  una subida del gas que exceda la parte de una wallet bloquea su firma.
  La CLI también exige el presupuesto de valor y gas de ejecución por lote.

El panel y la API usan simulación por defecto; el CLI tradicional sí carga sus
wallets al arrancar. Para probar solo direcciones públicas usá el panel.

## Controles y límites

**Avisos de la sesión.** Con el panel abierto, los diez eventos recientes se conservan en memoria hasta recargar. «Probar aviso» solicita permiso al navegador. Con la pestaña oculta, «Solo importantes» incluye último lote por suministro, interrupciones, resultados reales, pendientes y simulaciones con incidencias; «Todos» incluye aperturas normales y simulaciones correctas. El sonido de confirmación es independiente. El radar de Monad Testnet requiere el diálogo abierto, deja de consultar cuando encuentra resultados y recuerda hasta 100 eventos para evitar avisos repetidos. El suministro no garantiza cupo individual. La suspensión de pestañas puede demorar los avisos.

Referencias de automatización: [OneMint](https://github.com/Raashiyeeee/OneMint-Public) y [NFT Mint Radar](https://github.com/naurner/nft-mint-radar). Los avisos son locales, sin token ni envío a Telegram.

**Reventa parcial.** Al introducir la reventa neta hipotética por NFT, el informe divide el costo máximo del lote simulado entre ese ingreso neto y redondea hacia arriba a unidades enteras. Si faltan ingresos aun vendiendo todo, avisa. Los NFT sin vender no generan ingresos. Descontá comisiones, regalías aplicables y gastos de venta antes de ingresar el importe. El cálculo supone ventas independientes al mismo precio; no comprueba compradores ni liquidez y no ejecuta ventas.

Referencias: [Seaport, condiciones de ejecución parcial](https://github.com/ProjectOpenSea/seaport/blob/main/docs/SeaportDocumentation.md) y [ERC-2981, regalías](https://eips.ethereum.org/EIPS/eip-2981).

Al revisar una operación pendiente, si el proveedor reconoce el hash pero falta el recibo, el motor vuelve a consultar el recibo una sola vez tras 500 ms. Si sigue sin confirmación o se interrumpe la espera, conserva el registro y bloquea el reenvío. La conciliación únicamente consulta la red.

- **Comprobar preparación** en modo envío usa `preview: true` con las wallets
  cargadas y el presupuesto del lote. Muestra las simulaciones y las exclusiones
  por wallet; no firma ni reserva saldo. Con venta cerrada, tener permiso y
  cupo no equivale a una simulación correcta. El envío vuelve a validar el lote.
- El **límite acumulado** del panel se comparte entre pestañas del mismo
  servidor por Chain ID. Si se deja vacío toma el presupuesto del primer lote
  que llega a la firma. Se fija al reservar la primera firma; cada reserva suma
  precio y gas de ejecución máximo y se conserva incluso ante errores o timeout.
  No representa el gasto real. No cubre cargos adicionales de L1, otros procesos
  ni la CLI. Reiniciar el servidor reinicia el límite, no los registros pendientes.
- Se compara el hash del código desplegado al inicio, por wallet y antes de
  firmar. Detecta cambios del código en esa dirección, no cambios internos de
  estado ni actualizaciones de implementación detrás de un proxy.

- Se consulta la red real del proveedor, se exige bytecode en el destino y se
  comprueba la red de nuevo antes de firmar. En 10143 se exige el perfil de
  `WhitelistTestNFT` y se usa únicamente `mint(uint256)`.
- La cantidad es un entero de 1 a 100 y sigue sujeta a los límites del contrato.
  Precio y gas se calculan en enteros. No se toma un precio de una URL como
  autorización de gasto. El tope de gas en 10143 es 350 000 unidades × 250 gwei
  (0,0875 MON por wallet); la tarifa efectiva puede ser inferior.
- Los modos de envío vuelven a comprobar permisos y simulación. `instant` no
  omite los controles. `mirror` usa un evento como aviso y no copia la operación
  ajena. `stop` interrumpe la espera y evita nuevos envíos, no revierte los anteriores.
- En la conexión se comprueban Chain ID y bloque. Ethereum, Base, Arbitrum,
  Optimism y Polygon comparan su RPC público predeterminado con PublicNode.
  Con un RPC propio solo se compara si indicás un segundo nodo. Se elige
  la lectura más rápida entre nodos a un bloque o menos de la altura máxima
  observada. Los ms son una muestra al conectar, no una garantía de inclusión.
- En espera por contrato se pueden precodificar los argumentos por wallet.
  La comprobación del precio, los permisos, la simulación y el gas se hace
  al abrir. El tiempo de lote excluye la espera previa a la apertura.
- El bloqueo de ejecución se identifica por red, contrato y cantidad. Antes del
  envío se reserva por separado un archivo exclusivo en `.mint-pending/` por
  red, contrato y wallet, con cantidad, nonce y hash, sin claves ni transacciones
  firmadas. Cambiar la cantidad no desbloquea un intento incierto.
- La exclusión `.signing` abarca la misma wallet y red incluso entre contratos.
  Se relee el nonce antes de firmar. Al terminar el proceso, el sistema libera
  los bloqueos de `.locks/` sin borrar el hash pendiente. Los archivos vacíos
  de `.locks/` son permanentes: no borrarlos. Un bloqueo antiguo en la raíz
  requiere revisión manual. Usar la misma versión y directorio en todas las
  instancias; el bloqueo no coordina máquinas ni copias independientes.
- Si falta la respuesta, en la siguiente consulta de ese contrato con las mismas
  direcciones se revisan los pendientes **sin nuevos envíos para todo el lote**.
  Un nonce consumido por sí solo no prueba éxito. Se exige el mismo hash y
  recibo de reversión o éxito con tantos `Transfer` ERC-721 distintos desde
  cero al destinatario como se pidieron. Se consulta también `ownerOf` por
  token en el bloque del recibo. Si no hay acceso histórico, la propiedad
  difiere o la evidencia no coincide, el intento
  sigue bloqueado. No borrar los registros ni repetir desde otra copia del proyecto.
- No hay reenvíos ni reemplazos automáticos. El monitor solo reintenta lecturas
  transitorias, con espera creciente. Tras una confirmación completa, una nueva
  orden explícita es otro mint si aún hay cupo. No ejecutar CLI y panel en paralelo
  sobre la misma wallet ni alternar directorios: no comparten un gestor global de nonces.

La ruta comprobada es este ERC-721. La detección genérica por URL no demuestra
compatibilidad con SeaDrop, firmas, Merkle, proxies de contrato u otras ABI.
Los protocolos con permisos o precio no verificables pueden quedar bloqueados.
La VM no reproduce la disponibilidad del RPC real, la competencia entre usuarios,
la finalidad de Monad ni cambios de estado entre simulación e inclusión.
