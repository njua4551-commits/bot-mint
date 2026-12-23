# Panel local

Usá Node 22 o superior. Con `npm ci --ignore-scripts` y `node --test test/panel-access.test.js` podés probar el control de acceso sin billeteras, RPC ni transacciones.

El panel escucha en loopback. Al abrirlo, ingresá el token temporal que imprime la terminal al arrancar. No compartas ese registro. Si el registro no es privado, proporcioná `PANEL_TOKEN` por un gestor de secretos (32 a 256 caracteres ASCII sin espacios, aleatorio); así no se imprime. Cada recarga requiere volver a ingresarlo. Las llamadas locales a la API requieren `Authorization: Bearer <token>`. El navegador solicita un ticket efímero para los eventos.

No expongas el servicio mediante túneles, redirecciones de puertos ni proxies. Este control de acceso no valida transacciones ni protege frente a código malicioso ejecutado dentro del panel.
