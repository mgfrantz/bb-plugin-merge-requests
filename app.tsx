// Frontend entry for bb-plugin-merge-requests: wires BB's nav panel, thread
// side-panel tab, timeline tool cards, thread context chip, and follow-agent
// overlay from modular views under src/ui/.
import {
  definePluginApp,
  experimental_THREAD_CONTEXT_SEGMENT_GROUPS as SEGMENT_GROUPS,
} from "@get-bb/plugin-sdk/app";
import { AgentPrSegment, FollowAgent, MrToolCard } from "./src/ui/chat-surfaces.js";
import { Panel, PanelTab } from "./src/ui/panel.js";
import { PANEL_ID } from "./src/ui/shared.js";

export { splitUnifiedDiff } from "./src/ui/files-tab.js";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: PANEL_ID,
    title: "Merge Requests",
    icon: "GitMerge",
    path: "mr",
    component: Panel,
  });

  // Side-panel tab action beside a thread (knows its thread's checkout).
  app.slots.experimental_tab({
    id: PANEL_ID,
    title: "Merge Requests",
    icon: "GitMerge",
    tooltip: "Browse and act on pull/merge requests",
    context: { kind: "thread" },
    availability: "action",
    layout: "padded",
    component: PanelTab,
    run: ({ experimental_panel }) => {
      experimental_panel.openTab({
        tab: { id: PANEL_ID, context: { kind: "thread" }, availability: "action" },
        title: "Merge Requests",
      });
    },
  });

  // Fallback overlay when an agent announces a PR/MR without a thread segment mounted.
  app.slots.experimental_appOverlay({
    id: "follow-agent",
    component: FollowAgent,
  });

  // Render mr_view / mr_create tool rows as change-request cards.
  app.slots.experimental_timelineRenderer({
    kind: "tool",
    component: MrToolCard,
  });

  // Thread context chip that follows agent announcements into the side panel.
  app.slots.experimental_threadContextSegment({
    id: "agent-pr",
    title: "Merge Requests",
    group: SEGMENT_GROUPS.git,
    summary: AgentPrSegment,
  });
});
