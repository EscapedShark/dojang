// Tells whether code read from a chain is the Dojang this engine was built with.
import type { Hex } from 'viem';
import { dojangImmutables, dojangRuntime } from './dojang.ts';

/**
 * A contract can be asked its name, and can answer anything. Its code cannot lie: this compares
 * what is deployed with what this repository compiles to, byte for byte, leaving out only the
 * places where the constructor writes values that differ per deployment (the addresses it is wired
 * to and its signing domain; those are checked separately, by asking).
 */
export function isThisBuild(code: Hex | undefined): boolean {
  if (!code) return false;
  const deployed = code.toLowerCase().slice(2);
  const built = dojangRuntime.toLowerCase().slice(2);
  if (deployed.length !== built.length) return false;
  let at = 0;
  for (const [start, length] of dojangImmutables) {
    if (deployed.slice(at, start * 2) !== built.slice(at, start * 2)) return false;
    at = (start + length) * 2;
  }
  return deployed.slice(at) === built.slice(at);
}
