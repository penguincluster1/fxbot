import { cp, mkdir, rm } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const publicDir = new URL("../public/", import.meta.url);
const distDir = new URL("../dist/", import.meta.url);

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await cp(publicDir, distDir, { recursive: true });
console.log("FXBot static dashboard built to dist/");
