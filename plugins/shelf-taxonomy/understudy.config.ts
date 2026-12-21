/** End-to-end tests of this plugin in the ReadAware test runtime: `bunx understudy test` here, or `bun run e2e` at the root. */
import { pluginTestConfig } from "@readaware/plugin-testing";

export default pluginTestConfig(import.meta.dir);
