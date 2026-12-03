// Shared by the main thread and every wasi thread: memory limits and `env.read_custom_section`.
const PAGE = 65536;
exports.INITIAL_PAGES = 536870912 / PAGE; // 512 MiB, as --initial-memory in next.js/.cargo/config.toml
exports.MAXIMUM_PAGES = 4294967296 / PAGE; // 4 GiB
exports.createReadCustomSection = (getModule, getMemory) => {
  const decoder = new TextDecoder();
  return (namePtr, nameLength, targetPtr, targetLength) => {
    const memory = getMemory();
    const name = decoder.decode(new Uint8Array(new Uint8Array(memory.buffer, namePtr, nameLength)));
    const sections = WebAssembly.Module.customSections(getModule(), name);
    if (sections.length === 0) return 0;
    const section = new Uint8Array(sections[0]);
    if (targetLength < section.byteLength) return section.byteLength;
    new Uint8Array(memory.buffer, targetPtr, section.byteLength).set(section);
    return section.byteLength;
  };
};
exports.wasiOptions = () => {
  const root = require('node:path').parse(process.cwd()).root;
  return { version: 'preview1', env: process.env, preopens: { [root]: root } };
};
