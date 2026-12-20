import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import HomeShowcase from "./components/HomeShowcase.vue";
import AiDeployBuilder from "./components/AiDeployBuilder.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component("HomeShowcase", HomeShowcase);
    app.component("AiDeployBuilder", AiDeployBuilder);
  },
} satisfies Theme;
