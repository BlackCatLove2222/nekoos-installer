/**
 * Bundled by jsDelivr using Rollup v4.62.2 and esbuild v0.28.1.
 * Original file: /npm/@yume-chan/async@4.1.3/esm/index.js
 *
 * Do NOT use SRI with dynamically generated files! More information: https://www.jsdelivr.com/using-sri-with-dynamic-files
 */
class n{#s;get promise(){return this.#s}#t;#r;#e="running";get state(){return this.#e}constructor(){this.#s=new Promise((e,s)=>{this.#t=e,this.#r=s})}resolve=e=>{this.#t(e),this.#e="resolved"};reject=e=>{this.#r(e),this.#e="rejected"}}class o{nextId;pendingResolvers=new Map;constructor(e=0){this.nextId=e}add(){const e=this.nextId++,s=new n;return this.pendingResolvers.set(e,s),[e,s.promise]}getResolver(e){if(!this.pendingResolvers.has(e))return null;const s=this.pendingResolvers.get(e);return this.pendingResolvers.delete(e),s}resolve(e,s){const r=this.getResolver(e);return r!==null?(r.resolve(s),!0):!1}reject(e,s){const r=this.getResolver(e);return r!==null?(r.reject(s),!0):!1}}function i(t){return new Promise(e=>{globalThis.setTimeout(()=>e(),t)})}function l(t){return typeof t=="object"&&t!==null&&"then"in t}export{o as AsyncOperationManager,n as PromiseResolver,i as delay,l as isPromiseLike};
//# sourceMappingURL=/sm/26edcf2663750f487c0cb1d1b4e6b7b34ee51368917c15be63c07db5a81f6382.map