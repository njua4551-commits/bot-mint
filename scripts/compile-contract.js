'use strict';

const fs = require('node:fs');
const path = require('node:path');
const solc = require('solc');
const { getBytes, keccak256 } = require('ethers');

const root = path.resolve(__dirname, '..');
const source = 'contracts/WhitelistTestNFT.sol';

function compile() {
  const result = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { [source]: { content: fs.readFileSync(path.join(root, source), 'utf8') } },
    settings: {
      optimizer: { enabled: true, runs: 200 }, evmVersion: 'osaka',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode'] } }
    }
  }), {
    import(name) {
      if (!name.startsWith('@openzeppelin/contracts/') || name.includes('..')) return { error: 'Import inválido' };
      return { contents: fs.readFileSync(path.join(root, 'node_modules', name), 'utf8') };
    }
  }));
  for (const e of result.errors || []) {
    if (e.severity === 'error') throw new Error(e.formattedMessage);
  }
  const artifact = result.contracts[source].WhitelistTestNFT;
  const runtime = artifact.evm.deployedBytecode;
  const slots = Object.values(runtime.immutableReferences).flat().map(({ start, length }) => {
    if (length !== 32) throw new Error('Tamaño de immutable inesperado');
    return start;
  });
  const code = getBytes('0x' + runtime.object);
  if (!code.length || !artifact.evm.bytecode.object) throw new Error('Bytecode vacío');
  return { artifact, profile: { size: code.length, hash: keccak256(code), slots } };
}

if (require.main === module) {
  const { profile } = compile();
  console.log(solc.version(), 'Osaka', JSON.stringify(profile));
}
module.exports = { compile };
