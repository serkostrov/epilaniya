// CommonJS entry point for function runtimes that resolve index.handler.
// Bundle this file, index.mjs, relay.mjs and package.json at the archive root.
exports.handler = async function handler(event) {
  return (await import('./index.mjs')).handler(event);
};
