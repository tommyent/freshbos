/** A WASM file imported by the Worker: Cloudflare compiles it at deploy, the import gives the module. */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
