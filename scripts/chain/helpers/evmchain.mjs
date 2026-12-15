// Test helper: a real local EVM chain (ganache) with a real ERC-20 contract compiled by solc.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ganache = require('ganache');
const solc = require('solc');
const { ethers } = require('ethers');

const SRC = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract TestUSDT {
  string public name = "Test USDT"; string public symbol = "USDT"; uint8 public decimals;
  mapping(address => uint256) public balanceOf; uint256 public totalSupply;
  event Transfer(address indexed from, address indexed to, uint256 value);
  constructor(uint8 d, uint256 supply) { decimals = d; balanceOf[msg.sender] = supply; totalSupply = supply; emit Transfer(address(0), msg.sender, supply); }
  function transfer(address to, uint256 v) external returns (bool) {
    require(balanceOf[msg.sender] >= v, "balance"); balanceOf[msg.sender] -= v; balanceOf[to] += v; emit Transfer(msg.sender, to, v); return true;
  }
}`;

export function compileToken() {
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity', sources: { 'T.sol': { content: SRC } },
    settings: { evmVersion: 'paris', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  })));
  if (out.errors && out.errors.some((e) => e.severity === 'error')) throw new Error(out.errors.map((e) => e.formattedMessage).join('\n'));
  const c = out.contracts['T.sol'].TestUSDT;
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
}

export async function startChain({ port, chainId = 1337, decimals = 18 }) {
  const server = ganache.server({ chain: { chainId, networkId: chainId }, logging: { quiet: true }, wallet: { totalAccounts: 4, defaultBalance: 1000 } });
  await server.listen(port);
  const url = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: true });
  const deployer = new ethers.NonceManager(await provider.getSigner(0));
  const { abi, bytecode } = compileToken();
  const factory = new ethers.ContractFactory(abi, bytecode, deployer);
  const token = await factory.deploy(decimals, ethers.parseUnits('1000000', decimals));
  await token.waitForDeployment();
  const mine = async (n = 1) => { for (let i = 0; i < n; i++) await provider.send('evm_mine', []); };
  return { server, url, provider, deployer, token, tokenAddress: await token.getAddress(), decimals, chainId, mine, stop: () => server.close() };
}
