# Fusion · Panel local de mint EVM

Usá Node 22.13 o superior y Linux con `flock`. Antes de iniciar el panel, verificá el proyecto sin billeteras ni RPC:

```sh
npm ci --ignore-scripts
npm run compile
npm test
```

`npm start` abre el servicio en `http://127.0.0.1:8787` e intenta conectar con un RPC. Empezá en **Simulación** con direcciones públicas. Consultá la [guía de redes, presupuestos y recuperación de pendientes](MEJORAS-SEGURIDAD.md) y el [contrato de Monad Testnet](contracts/README.md). Las pruebas locales no validan un despliegue ni garantizan resultados con fondos reales.

Usá una sola carpeta de trabajo para operar: dos instalaciones independientes no comparten el registro de pendientes. No borres `.mint-pending/` para reintentar una operación.

El panel escucha en loopback. Al abrirlo, ingresá el token temporal que imprime la terminal al arrancar. No compartas ese registro. Si el registro no es privado, proporcioná `PANEL_TOKEN` por un gestor de secretos (32 a 256 caracteres ASCII sin espacios, aleatorio); así no se imprime. Cada recarga requiere volver a ingresarlo. Las llamadas locales a la API requieren `Authorization: Bearer <token>`. El navegador solicita un ticket efímero para los eventos.

No expongas el servicio mediante túneles, redirecciones de puertos ni proxies. Este control de acceso no valida transacciones ni protege frente a código malicioso ejecutado dentro del panel.
