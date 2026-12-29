import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** Links the banks that load on demand, so browsers fetch them when idle and the service worker keeps them offline. */
const linkLazyBanks: Plugin = {
  name: "link-lazy-banks",
  transformIndexHtml: {
    order: "post",
    handler: (html, { bundle }) => Object.values(bundle ?? {})
      .filter((file) => file.type === "chunk" && file.name.startsWith("bank-") && !html.includes(file.fileName))
      .map((file) => ({ tag: "link", attrs: { rel: "prefetch", href: `./${file.fileName}` }, injectTo: "head" })),
  },
};

export default defineConfig({
  base: "./",
  plugins: [react(), linkLazyBanks],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules")) return "vendor";
          if (id.includes("questions-ctsi") || id.includes("final-cram-ctsi")) return "bank-ctsi";
          if (id.includes("questions-ctsd") || id.includes("final-cram-ctsd")) return "bank-ctsd";
          if (id.includes("questions.generated") || id.includes("final-cram.generated")) return "bank-cts";
          return undefined;
        },
      },
    },
  },
});
