import { createPluginServer } from "@harnessbridge/plugin-sdk";
import { createMockAdapter } from "./index.js";

createPluginServer({ adapter: createMockAdapter() });
