# WhitelistTestNFT

ERC-721 local, sin desplegar. El constructor exige `block.chainid == 10143`
(Monad Testnet). Usa OpenZeppelin Contracts 5.4.0, Solidity 0.8.31,
optimizador con 200 ejecuciones y EVM Osaka. `npm run compile` compila en
memoria e imprime el perfil; no publica el contrato.

Constructor en orden: `name_`, `symbol_`, `baseURI_`, `maxSupply_`,
`maxPerWallet_`, `mintPrice_` (wei por NFT) e `initialOwner`. Para una primera
prueba gratuita conviene precio 0 y cupo 1. Los límites y el precio son
inmutables. La URI base no tiene setter; el contenido remoto depende del alojamiento.

La venta nace cerrada y la lista vacía. El propietario administra la lista
con `setWhitelist(address[],bool)`, abre y cierra con `setSaleActive(bool)`
y puede pausar el mint con `pause()` y reanudarlo con `unpause()`.
La pausa no afecta las transferencias. La propiedad se transfiere en dos pasos
y no se puede renunciar a ella. Solo el propietario puede retirar fondos de prueba.

La única función de mint es `mint(uint256)`. Comprueba `msg.sender`, precio
exacto, cupo acumulado y suministro. Transferir un NFT no recupera cupo.
`isWhitelisted(address)` es una consulta pública, no una prueba Merkle.

`scripts/compile-contract.js` y `src/mint/testnet-profile.json` definen la
huella del código desplegado excluyendo las palabras inmutables del constructor.
También importa la ruta de los archivos fuente por los metadatos de Solidity.
Si cambia la compilación, revisar las diferencias en vez de omitir el control.
La huella no certifica al propietario ni identifica un despliegue concreto.

[Pruebas, simulación y pendientes](../MEJORAS-SEGURIDAD.md)
