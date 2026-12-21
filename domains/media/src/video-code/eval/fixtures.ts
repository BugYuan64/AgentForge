import type { VideoCategory } from "../../shared/contracts/index.js";

export interface BenchmarkScenario {
  id: string;
  name: string;
  category: VideoCategory;
  templateId: string;
  brief: string;
  mode: "storyboard" | "batch";
  includeCustomShot?: boolean;
  batchRows?: Array<Record<string, unknown>>;
}

export const INVALID_MARKETING_ROW_ID = "missing-metric";

export const BENCHMARK_SCENARIOS: BenchmarkScenario[] = [
  {
    id: "bench-product-promo",
    name: "Product launch promo",
    category: "product_promo",
    templateId: "tpl-product-promo",
    brief:
      "Ship Video Like Software. Introduce VideoCreator, show the Studio workflow, and close with illustrative iteration metrics.",
    mode: "storyboard",
  },
  {
    id: "bench-ui-demo",
    name: "Studio render queue walkthrough",
    category: "ui_demo",
    templateId: "tpl-ui-demo",
    brief:
      "Walk through the sample Studio dashboard and highlight the render queue and an in-progress shot.",
    mode: "storyboard",
  },
  {
    id: "bench-tech-explainer",
    name: "Architecture and code explainer",
    category: "tech_explainer",
    templateId: "tpl-tech-explainer",
    brief:
      "From storyboard to QC. Explain the role-scoped pipeline with a flow diagram, a code excerpt, and a custom closing shot.",
    mode: "storyboard",
    includeCustomShot: true,
  },
  {
    id: "bench-data-viz",
    name: "Quarterly adoption data story",
    category: "data_viz",
    templateId: "tpl-data-viz",
    brief: "Animate four quarters of sample output and highlight the final quarter.",
    mode: "storyboard",
  },
  {
    id: "bench-motion-poster",
    name: "Vertical kinetic launch poster",
    category: "motion_poster",
    templateId: "tpl-motion-poster",
    brief: "Reveal the launch typography and call to action in a vertical 9:16 poster.",
    mode: "storyboard",
  },
  {
    id: "bench-marketing-batch",
    name: "Three-row marketing batch",
    category: "marketing_batch",
    templateId: "tpl-marketing-batch",
    brief:
      "Render two marketing variants and verify that an invalid middle row is rejected in isolation.",
    mode: "batch",
    batchRows: [
      {
        itemId: "launch",
        headline: "Launch a new collection",
        metricValue: "12",
        metricLabel: "Starter layouts",
        sellingPoints: ["Consistent typography", "Reusable scenes"],
        ctaText: "Explore layouts",
      },
      {
        itemId: INVALID_MARKETING_ROW_ID,
        headline: "Scale your campaign",
        metricLabel: "Creative variants",
        sellingPoints: ["Reusable campaign copy"],
        ctaText: "See variants",
      },
      {
        itemId: "seasonal",
        headline: "Refresh your seasonal creative",
        metricValue: "3",
        metricLabel: "Ready-to-use themes",
        sellingPoints: ["Vertical layouts", "Configurable campaign copy"],
        ctaText: "Browse themes",
      },
    ],
  },
];
