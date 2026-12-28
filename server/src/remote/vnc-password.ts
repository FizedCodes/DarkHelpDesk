import crypto from "node:crypto";

const VNC_KEY = Buffer.from([23, 82, 107, 6, 35, 78, 88, 7]);

function reverseBits(value: number): number {
  let out = 0;
  for (let i = 0; i < 8; i += 1) {
    out = (out << 1) | ((value >> i) & 1);
  }
  return out;
}

// Compact DES-ECB used only to encode a one-time VNC session password for TightVNC/UltraVNC.
function desEncryptBlock(block: Buffer, key: Buffer): Buffer {
  const preparedKey = Buffer.from(key.map(reverseBits));
  return desBlock(block, preparedKey);
}

export function encodeVncPassword(password: string): string {
  const raw = Buffer.alloc(8);
  Buffer.from(password, "ascii").copy(raw, 0, 0, 8);
  return desEncryptBlock(raw, VNC_KEY).toString("hex");
}

/**
 * UltraVNC reads `passwd=` with GetPrivateProfileStruct, which expects the hex
 * bytes followed by a one-byte checksum (sum of the bytes mod 256). Without the
 * checksum the read fails, UltraVNC treats the password as unset and opens its
 * "no password" properties dialog on the friend's desktop.
 */
export function encodeUltraVncIniPassword(password: string): string {
  const hex = encodeVncPassword(password);
  const bytes = Buffer.from(hex, "hex");
  const checksum = bytes.reduce((sum, byte) => (sum + byte) & 0xff, 0);
  return `${hex}${checksum.toString(16).padStart(2, "0")}`.toUpperCase();
}

export function randomVncPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += alphabet[crypto.randomInt(alphabet.length)];
  }
  return out;
}

// Minimal DES implementation sufficient for 8-byte VNC password blocks.
function desBlock(block: Buffer, key: Buffer): Buffer {
  const data = bytesToBits(block);
  const subkeys = desSubkeys(key);
  const permuted = permute(data, IP);
  let left = permuted.slice(0, 32);
  let right = permuted.slice(32);
  for (let round = 0; round < 16; round += 1) {
    const nextLeft = right;
    const f = feistel(right, subkeys[round]);
    right = xor(left, f);
    left = nextLeft;
  }
  return bitsToBytes(permute(right.concat(left), FP));
}

function desSubkeys(key: Buffer): number[][] {
  const bits = permute(bytesToBits(key), PC1);
  let c = bits.slice(0, 28);
  let d = bits.slice(28);
  const keys: number[][] = [];
  for (let i = 0; i < 16; i += 1) {
    c = rotate(c, SHIFTS[i]);
    d = rotate(d, SHIFTS[i]);
    keys.push(permute(c.concat(d), PC2));
  }
  return keys;
}

function feistel(right: number[], subkey: number[]): number[] {
  const expanded = permute(right, E);
  const mixed = xor(expanded, subkey);
  const sOut: number[] = [];
  for (let i = 0; i < 8; i += 1) {
    const chunk = mixed.slice(i * 6, i * 6 + 6);
    const row = (chunk[0] << 1) | chunk[5];
    const col = (chunk[1] << 3) | (chunk[2] << 2) | (chunk[3] << 1) | chunk[4];
    const val = SBOX[i][row][col];
    sOut.push((val >> 3) & 1, (val >> 2) & 1, (val >> 1) & 1, val & 1);
  }
  return permute(sOut, P);
}

function bytesToBits(buf: Buffer): number[] {
  const bits: number[] = [];
  for (const byte of buf) {
    for (let i = 7; i >= 0; i -= 1) bits.push((byte >> i) & 1);
  }
  return bits;
}

function bitsToBytes(bits: number[]): Buffer {
  const out = Buffer.alloc(bits.length / 8);
  for (let i = 0; i < out.length; i += 1) {
    let value = 0;
    for (let b = 0; b < 8; b += 1) value = (value << 1) | bits[i * 8 + b];
    out[i] = value;
  }
  return out;
}

function permute(bits: number[], table: number[]): number[] {
  return table.map((index) => bits[index - 1]);
}

function xor(a: number[], b: number[]): number[] {
  return a.map((bit, i) => bit ^ b[i]);
}

function rotate(bits: number[], count: number): number[] {
  return bits.slice(count).concat(bits.slice(0, count));
}

const IP = [58,50,42,34,26,18,10,2,60,52,44,36,28,20,12,4,62,54,46,38,30,22,14,6,64,56,48,40,32,24,16,8,57,49,41,33,25,17,9,1,59,51,43,35,27,19,11,3,61,53,45,37,29,21,13,5,63,55,47,39,31,23,15,7];
const FP = [40,8,48,16,56,24,64,32,39,7,47,15,55,23,63,31,38,6,46,14,54,22,62,30,37,5,45,13,53,21,61,29,36,4,44,12,52,20,60,28,35,3,43,11,51,19,59,27,34,2,42,10,50,18,58,26,33,1,41,9,49,17,57,25];
const E = [32,1,2,3,4,5,4,5,6,7,8,9,8,9,10,11,12,13,12,13,14,15,16,17,16,17,18,19,20,21,20,21,22,23,24,25,24,25,26,27,28,29,28,29,30,31,32,1];
const P = [16,7,20,21,29,12,28,17,1,15,23,26,5,18,31,10,2,8,24,14,32,27,3,9,19,13,30,6,22,11,4,25];
const PC1 = [57,49,41,33,25,17,9,1,58,50,42,34,26,18,10,2,59,51,43,35,27,19,11,3,60,52,44,36,63,55,47,39,31,23,15,7,62,54,46,38,30,22,14,6,61,53,45,37,29,21,13,5,28,20,12,4];
const PC2 = [14,17,11,24,1,5,3,28,15,6,21,10,23,19,12,4,26,8,16,7,27,20,13,2,41,52,31,37,47,55,30,40,51,45,33,48,44,49,39,56,34,53,46,42,50,36,29,32];
const SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const SBOX = [
  [[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7],[0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8],[4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0],[15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13]],
  [[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10],[3,13,4,7,15,2,8,14,12,0,1,10,6,9,11,5],[0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15],[13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9]],
  [[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8],[13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1],[13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7],[1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12]],
  [[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15],[13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9],[10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4],[3,15,0,6,10,1,13,8,9,4,5,11,12,7,2,14]],
  [[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9],[14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6],[4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14],[11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3]],
  [[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11],[10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8],[9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6],[4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13]],
  [[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1],[13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6],[1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2],[6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12]],
  [[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7],[1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2],[7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8],[2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11]],
];
