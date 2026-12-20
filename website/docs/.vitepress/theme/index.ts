import { h } from "vue";
import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import HomeShowcase from "./components/HomeShowcase.vue";
import AiDeployBuilder from "./components/AiDeployBuilder.vue";
import ImageZoom from "./components/ImageZoom.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      "layout-bottom": () => h(ImageZoom),
    });
  },
  enhanceApp({ app }) {
    app.component("HomeShowcase", HomeShowcase);
    app.component("AiDeployBuilder", AiDeployBuilder);
  },
} satisfies Theme;
