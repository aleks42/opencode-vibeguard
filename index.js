// OpenCode plugin entrypoint.
// The host resolves this directory via package.json `exports`; keeping a real
// file here also covers hosts that fall back to `index`.
export { default } from "./src/index.js"
