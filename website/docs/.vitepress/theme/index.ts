import { h } from "vue";
import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import HomeShowcase from "./components/HomeShowcase.vue";
import AiDeployBuilder from "./components/AiDeployBuilder.vue";
import ImageZoom from "./components/ImageZoom.vue";
import HeroTelemetryCard from "./components/HeroTelemetryCard.vue";
import "./custom.css";

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      "home-hero-info-before": () =>
        h("div", { class: "qp-hero-kicker" }, [
          h("span", { class: "qp-hero-kicker-dot", "aria-hidden": "true" }),
          h("span", "v1.6.1 · Cloudflare Workers + D1 · MIT"),
        ]),
      "home-hero-image": () => h(HeroTelemetryCard),
      "layout-bottom": () => h(ImageZoom),
    });
  },
  enhanceApp({ app }) {
    app.component("HomeShowcase", HomeShowcase);
    app.component("AiDeployBuilder", AiDeployBuilder);
  },
} satisfies Theme;
