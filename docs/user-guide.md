# MindBlown User Guide

Welcome. This guide walks you through planning a real project in MindBlown, from the first blank canvas to tracking progress, projecting a schedule, and running a daily standup. MindBlown's core idea is simple: the mindmap *is* your project plan. You brainstorm a tree, estimate the leaves, and everything above -- effort totals, progress, health, schedules -- computes itself. There is no "convert idea to task" step. A node starts as a label and gradually becomes a task as you add properties to it.

By the end of this guide you will know how to:

- Create a map and structure work as a mindmap using the keyboard
- Use AI brain-dump to turn prose into a starter tree
- Enrich a node into a task with estimates, dates, and a status
- Read the auto-computed progress rollups and health signals
- Set up dependencies, see a critical path, and project a finish date
- Organize releases with versions, milestones, and sprints
- Switch between mindmap, kanban, gantt, list, calendar, hill chart, and workload views
- Use the v0.7.0 AI features -- brain-dump, breakdown, calibrated estimates, semantic search, and standup narratives

If you have not installed MindBlown yet, start with the [README](../README.md). For the "why" behind the tool, read the [product vision](product-vision.md).

---

## 1. Your first map

When you log in you land on the dashboard. It lists every map you have access to. To create a new one, click **+ New Map** in the top right. A prompt appears asking for a name -- type it and press Enter.

You land on an empty canvas with a single root node in the middle, already selected. That is your project. Rename the root by pressing `F2` or by double-clicking it.

Every map has an **effort unit** -- `hours`, `days`, or `points`. `days` is the default and is a good fit for most software projects; `hours` suits short consulting engagements; `points` is there if you run a story-point workflow. You can change the effort unit per map from the workspace settings later. Values are not automatically reinterpreted when you switch -- `5 hours` does not become `5 days`.

[screenshot: empty map with a single root node selected, toolbar on top, sidebar on right]

A few things about the canvas:

- Scroll to zoom. Drag on empty space to pan. `Cmd/Ctrl+0` fits the whole tree to the screen.
- Click a node to select it. Double-click to edit the label. Press `Escape` to stop editing.
- The sidebar on the right is the **Property Panel** -- it shows whichever node is selected and is where you enrich nodes into tasks.

---

## 2. Brainstorming: getting ideas out of your head

There are two ways to turn a blank canvas into a project structure. Learn both. Start with whichever feels natural for the project in front of you.

### 2a. Manual: keyboard-first tree building

The editor is built for the keyboard. With the root node selected, press `Tab`. A new child node appears, already in edit mode. Type a label, press `Enter`, and a sibling is created below it. Press `Tab` again and that sibling gets a child. This is the entire rhythm of brainstorming in MindBlown:

- `Tab` -- create a child under the selected node
- `Enter` -- create a sibling (at the same level)
- `F2` -- rename the selected node
- `Delete` / `Backspace` -- remove the selected node (and any descendants)
- `Space` -- collapse or expand the subtree below the selected node
- Arrow keys -- move the selection left (parent), right (first child), up and down (siblings)
- `Cmd/Ctrl+A` -- select all nodes
- `Cmd/Ctrl+0` -- fit the map to the screen
- `Cmd/Ctrl+Shift+Up` / `Cmd/Ctrl+Shift+Down` -- collapse all / expand all (the **Collapse all** / **Expand all** toolbar buttons); drilled into a subtree, only that subtree changes
- `Escape` -- if you are drilled into a subtree, go back up one level; otherwise clear selection

A typical first pass: top-level branches for the functional areas of the project ("Design", "Backend", "Frontend", "Launch"), then one more level of specifics under each. You are not trying to estimate anything yet. You are thinking out loud with structure.

[screenshot: a freshly brainstormed tree with 4 top-level branches, each with 2-3 children, radial layout]

Drag a node and it stays where you dropped it -- freeform positioning is first-class. If you want to tidy up, pick a layout from the toolbar: radial, left-to-right, top-down, or org chart.

### 2b. AI brain-dump: prose to tree in one step

If you already have a description somewhere -- a kickoff doc, meeting notes, a Slack thread, a feature brief -- you do not have to retype it into nodes. Right-click the node you want the new subtree to hang off, and pick **AI Brain Dump** from the context menu.

A modal appears with a textarea. Paste your prose and click **Generate**. MindBlown sends the text to the configured language model and returns a nested tree, which replaces the textarea with a flat, indented preview of the proposed nodes. Every row is editable -- tweak the label, adjust the estimate, or click the red `×` to drop a node you do not want. When you are happy, click **Create N nodes** and the subtree is created under the node you started from. Click **Cancel** and nothing changes.

Brain-dump is the fastest way to bootstrap a project from an existing artifact. It is not magic; expect to tidy the tree afterwards. Think of it as a motivated intern who takes notes for you.

[screenshot: brain-dump modal showing the indented preview with editable rows and the "Create N nodes" button]

---

## 3. From ideas to tasks: gradual enrichment

Not every node has to be a task. A brainstorming map with fifty nodes and zero estimates is still a useful artifact. But at some point, a handful of nodes graduate from "idea" to "real work I need to track." Here is how.

Click the node. The **Property Panel** opens on the right. It has fields for:

- **Description** -- rich text, the long-form body of the node. Every node is also a mini-page.
- **Status** -- `To Do`, `In Progress`, `Done`, or `Blocked`.
- **Priority** -- P0 through P3.
- **Assignee** -- pick a workspace member.
- **Due date** -- and optionally a start date, for duration-based planning.
- **Effort estimate** -- see the next section.
- **Percent complete** -- see section 6.
- **Version / Milestone / Sprint** -- release planning tags, covered in section 9.

You do not need to fill any of these in to have a valid node. Add only what you need. The moment a node has a status, it starts showing up on the kanban board. Give it a due date and it appears on the calendar. Add an assignee and it counts toward that person's workload. Each field you add unlocks a new way to view the same node -- this is what we mean by "gradual enrichment."

[screenshot: property panel with description, status dropdown, due date, assignee, and effort fields visible]

---

## 4. Estimating effort

This is the most important section in the guide. The way you estimate in MindBlown is a little different from every other PM tool, and getting it right is what makes the rest of the product work.

### The leaf rule

**Only leaf nodes get estimates. Parent nodes compute their estimate by summing their children.** You never type an estimate into a parent. If a node has children, its effort number is derived, not stored.

This has two consequences:

1. **Breakdown is estimation.** If a node feels too big to guess at, split it into children. Estimate the children. The parent's total emerges. Splitting a 20-day "Redesign checkout" node into 5 child tasks you can each estimate more confidently is how you get honest numbers.
2. **Moving a leaf reshapes the plan.** Drag a leaf under a different parent and both the old and new parents recompute instantly. The tree is live.

The effort unit you picked when creating the map (days / hours / points) is the unit for every estimate in that map. You can change it later in map settings, but values are not automatically reinterpreted -- `5 hours` does not become `5 days`.

### Manual estimates

With a leaf selected, type a number into the **Estimate** field in the property panel. That is all.

### AI-calibrated estimates

Next to the estimate field there is an **AI** button. Click it and MindBlown asks the configured model to estimate the work, using the node's label and description plus surrounding context. But there is a twist: before the suggestion is shown to you, it is multiplied by a **calibration factor** based on your own historical data.

Here is how that works. Over time, as you log actual effort on completed nodes, MindBlown builds a ratio of what you planned versus what it actually took. If on average your real efforts come in 1.4x over plan, the raw AI estimate is multiplied by 1.4 before you see it. This is velocity correction -- it fights optimism bias without you having to think about it.

The suggestion is shown with three numbers: the **calibrated estimate** (what you should use), the **raw estimate** (what the model said), and a **sample count** -- how many completed nodes the calibration is based on. If samples is 0, no calibration has happened yet and you are looking at the raw number. Trust it less. The more work you complete, the better the calibration gets.

Click **Accept** to apply the number, or close the dialog to ignore it. The AI never writes to your map without confirmation.

---

## 5. Tracking progress

Once estimates are in place, actual work happens. As each leaf moves along, update its **Percent complete** field (0 to 100) from the property panel.

You never update percent complete on a parent. Like estimates, parent progress is computed.

### The weighted rollup

A parent's progress is the **effort-weighted average** of its children:

```
parent.progress = sum(child.estimate * child.progress) / sum(child.estimate)
```

This is the right way to roll up progress, and it matters. Consider two sibling leaves:

| Leaf | Estimate | Progress |
|------|----------|----------|
| A    | 2 days   | 50%      |
| B    | 8 days   | 0%       |

A naive average says the parent is at 25% complete. But the real answer is:

```
(2 * 50 + 8 * 0) / (2 + 8) = 100 / 10 = 10%
```

The parent is **10% complete**, not 25%, because the 8-day task carries four times the weight of the 2-day task. That single leaf dominates the rollup. If you were judging the project by the unweighted number you would be wildly optimistic.

This weighting applies all the way to the root. Glance at the root node and you see the effort-weighted progress of the entire project in one number.

[screenshot: a small subtree showing child leaves with their estimates and progress, and the computed parent number visible on the parent node]

---

## 6. Health signals

Effort and progress give you numbers. Health signals tell you whether those numbers are *okay*.

Every node has a health state:

- **On track** -- progress is roughly proportional to the time elapsed between now and the due date.
- **At risk** (amber) -- progress is lagging. You are not yet in trouble, but you will be soon.
- **Behind** (red) -- progress is significantly off what you would need to finish on time.

Health is computed from the due date, the elapsed share of that window, and the current percent complete. A leaf with a due date 10 days away, 5 days in, and at 20% complete is behind. A leaf with no due date is always "on track" -- the signal is optional and opt-in.

### Worst-child-wins propagation

Here is the part worth pinning to your monitor: **a parent's health equals the worst health of any descendant**. One leaf somewhere deep in the tree turning red drags the entire ancestor chain red, all the way to the root.

This sounds alarming. It is a feature. It means you do not have to go looking for problems. A single stuck task cannot hide in a subtree; it lights up its branch. Open the map, find the red or amber branches, drill in, and you are already looking at the problem.

The corollary: green means green. If your root node is green, every descendant is on track. You do not need to audit; the rollup already did.

[screenshot: a map where one leaf deep in the Backend branch is red, and the Backend branch and root are both amber/red]

---

## 7. Dependencies and schedule

Progress is one half of planning. The other half is *when*.

### Creating a dependency

Dependencies have four types. Pick whichever models the real-world constraint:

| Type | Meaning                                             |
|------|-----------------------------------------------------|
| FS   | Finish-to-Start -- B starts after A finishes (most common) |
| SS   | Start-to-Start -- B cannot start until A starts    |
| FF   | Finish-to-Finish -- B cannot finish until A finishes |
| SF   | Start-to-Finish -- B cannot finish until A starts  |

As of v0.7.0 you create dependencies through the API or via the `add_dependency` MCP tool -- there is not yet a direct gesture on the canvas. Once created, they render on the mindmap as dotted lines between nodes, and on the Gantt view as arrows between bars. The planning math (critical path, schedule projection) picks them up immediately. Removal is the same: `remove_dependency` via MCP or the API.

### Critical path

Once you have a few dependencies in place, MindBlown walks the graph and highlights the **critical path** -- the longest chain of dependent tasks that determines the earliest possible finish. Nodes on the critical path get a distinct visual marker. A one-day slip on a critical-path task slips the whole project by a day. A slip on a non-critical task absorbs into slack.

### Schedule projection

The schedule computation takes estimates, dependencies, the project start date, and the effort-unit conversion (hours-per-day if you are in hours) and produces a projected timeline. The Gantt view is the visual expression of that computation. You can also pull it programmatically via the `get_schedule` MCP tool if you are driving MindBlown from an AI agent -- see the [MCP guide](mcp-guide.md).

Change any input -- extend an estimate, add a dependency, mark a blocker done -- and the projection updates instantly. You are not running a scheduler; you are looking at one.

[screenshot: gantt view with critical-path tasks highlighted in red and dependency arrows between bars]

---

## 8. Versions, milestones, and sprints

So far we have organized work by *what* -- the functional structure of the tree. Release planning is about *when*. MindBlown handles "when" as a separate layer, orthogonal to the tree. This is the single most important thing to understand about how MindBlown models release planning.

**You do not move nodes to plan releases. You tag them.**

There are three entities in the release layer, each with its own purpose.

### Versions

A version is a **release container**, like `V1` or `2.0`. Create versions from the **Versions panel** in the sidebar -- not by creating a node in the tree. A version has a name, a target date, and a status (planning, active, released, archived).

To put a node into a version, select the node and pick the version in the property panel. The node does *not* move in the tree. It just gains a tag. The same node can contribute to the functional area it lives in (say, "Compliance > Data Retention") *and* ship in V2.

### Milestones

A milestone is a **key deliverable** within a version -- "Billing module complete", "Public beta", "Kernsystem MVP". Milestones are first-class entities, not a boolean flag on a node. Create them from the Versions panel under their owning version. Give them a name, a target date, and link any nodes that contribute to the milestone.

Milestone progress is itself a weighted rollup over the linked nodes. On the Gantt view, milestones appear as diamonds.

### Sprints (cycles)

A sprint is an **optional** time-boxed iteration within a version. One to four weeks is typical. Create sprints from the **Sprint panel**. Assign leaf nodes to a sprint from the property panel, or in bulk by multi-selecting leaves and using the bulk-assign action.

Everything in MindBlown works without sprints. If you are not a sprint team, ignore this layer entirely; the planning loop is complete without it. If you do run sprints, you get a sprint overview, rollover for unfinished items, and a sprint filter on every view.

### Why the tags are orthogonal

Imagine a feature called "Invoice export". In the tree it lives under `Compliance > Reporting > Exports`. That is where it belongs functionally -- anyone looking for reporting work finds it there. Separately, it is tagged to `V1`, linked to the `Billing` milestone, and assigned to `Sprint 3`. None of those tags move the node in the tree. You can answer "what work is left in V1?" and "what does the Compliance area look like?" without those two views fighting over where the node lives.

---

## 9. Views

Everything we have covered so far happens on the mindmap -- and the mindmap is always the primary surface. But the same data renders as several other views when you need a different angle. Switch with the view picker in the top toolbar. There is no sync step and no data transformation; it is the same nodes, re-rendered.

On a narrower window the header makes room in two steps. First the less used buttons on the right (Plan health, Sprints, Triage, Blocked and so on) move into the **⋯** menu; a red dot on it means something in there needs a look, such as a blocked ticket. Then the views that don't fit move under **More**, at the end of the row. **Wiki** and the view you are on always stay visible.

| View        | When to use it                                                           |
|-------------|--------------------------------------------------------------------------|
| Mindmap     | Planning, restructuring, brainstorming -- the primary surface            |
| Kanban      | Day-to-day task flow, grouped by status, priority, assignee, or sprint   |
| Gantt       | Timeline review, dependency chains, critical path, schedule conversations |
| List/Table  | Spreadsheet-style bulk edits, sorting, filtering, and cross-cutting views |
| Calendar    | "What is due this week" at a glance                                      |
| Hill Chart  | Honest status without percent-complete theatre -- are we figuring it out, or executing? |
| Workload    | Who is overloaded, who has slack, who should take the next item          |
| Files       | Every file and link hung anywhere in the map, in one list -- and the place to drop what belongs to the map rather than to one node |

A node tagged into V1, assigned to Sprint 3, and living under `Compliance > Reporting` appears everywhere the moment you add the tag. You never file the same work in two places.

When the map belongs to a product, the Kanban toolbar has a **This map / Whole product** toggle. Whole product puts the cards of every map of the product you can view on one board. Because maps can have different status workflows, the columns are the status categories: To do, In progress, Done, plus No status. Each card carries a chip naming its map, and the chip row above the board narrows it to one map. Click a card to open it in its own map. Drop a card on a column to give it the first status of that category in its own map's workflow. A card dropped into the category it is already in keeps its status. The sprint, version and phase filters only narrow the open map's cards. Desktop only.

### The Wiki's start page

The **Wiki** view opens on a start page: the map's name and the first sentence of its description, a large search box (the same search as in the header: pages, files and tickets), the team's **Start here** pages, the topics as cards, and **New page** if you can edit. Click a card to list the pages of that topic; **Start here** is then below them. A map without topics shows its pages by folder instead. With a page, a tour or a proposal open, the sidebar has a search box of its own, for the wiki's pages.

**Ask about this project** is at the top of the start page and of every page. It is missing only where the map's AI policy allows no AI chat.

The page is generated, so there is nothing to maintain. **Home** at the top of the sidebar leads back to it. A link to a page or a section still opens that page directly. The overview is a normal page, first in the sidebar: `docs/overview.md`, else the README or index in `docs/`, else the README of the repository.

On the phone the wiki is the **Wiki** tab. A link to the wiki, a page or a section opens there, and Back leads to the page before it. With view access only, a map opens on this tab, as on the desktop.

### Editing wiki pages

With edit permission, open a page and click **Edit**, or click **New page**. **Save** puts the text live at once: everyone who can read the page sees it, and a new page is in the sidebar and in the search. The repository keeps a record of every save; **View change** opens it. If someone else changed the page while you were writing, nothing is saved, your text stays in the editor, and you are told so.

Lines you type under each other stay separate lines on the page. For this, MindBlown saves two spaces at the end of such a line, the Markdown line break; the editor doesn't show them. Existing text that was wrapped by hand still reads as one paragraph, also after you edit it.

Sometimes a save cannot go live yet, for example while the repository's checks are running. The page then says **Saved, not live yet** with the reason, also after a reload and for every other editor, and **Read the waiting text** shows what was saved. A new page that waits is listed under **Not live yet** in the sidebar. MindBlown keeps trying for an hour; after that a person merges it on the Approvals page. People who can only view the map do not see waiting changes.

Two kinds of save always wait for a person:

- a file outside `docs/` (such as the README), and any `CLAUDE.md` or `AGENTS.md`
- an edit by an AI agent or with an API key (`propose_doc_edit`)

To have every save looked at first, a map admin turns on **More > Wiki edits need approval first**, or sets `wikiEditsNeedApproval` with the `update_map` MCP tool. It is off by default. Saves then wait on the Approvals page.

### Grouping wiki pages by topic

The Wiki sidebar can group its pages by topic instead of by folder. Each map has its own topics, in its own order; no file in the repository is moved or changed. With edit permission, open **More > Edit topics** to add, rename, reorder or delete them. Deleting a topic never deletes a page: its pages move to **Not sorted yet** at the end of the sidebar.

- A page has one topic or none. Change it at the top of the page itself. **New page** asks for it too; it applies once the page is live.
- **First pages.** The pages of a topic are listed by title. To show the ones people need first, open **First pages** under a topic in **Edit topics**, pick up to three and put them in order. They lead the topic's card on the start page, the opened topic and the sidebar; the others follow by title. A page that is moved to another topic, renamed or deleted drops out, and the next one moves up. People who cannot see a picked page see the next one in its place.
- **Suggest topics** lets the map's AI read the title and start of every page without a topic and propose one. You see all of it at once, change what you like, then approve or drop it. Nothing changes before you approve. With AI off, everything else works by hand.
- **Propose a structure** sets up a wiki that has none in one review. It is the **Structure** step of the **Wiki setup** card, which map admins see on the Wiki tab while the map has no topics or nothing under **Start here**.
  - The map's AI proposes up to 8 topics, a topic per page, and 2 to 5 **Start here** pages with a reason each. Rename or leave out a topic, move a page, untick a **Start here** page, then **Approve** applies all of it. Nothing changes before that.
  - Only what is missing is proposed: topics and pinned pages you already have stay as they are.
  - A proposed **Start here** page that people with view access cannot see is marked.
  - **Not now** dismisses the step. An archived map is not offered it, and with AI off you add topics and pin pages by hand.
- **New pages sort themselves.** On a map that has topics, the map's AI puts a page without a topic into the topic that fits. This happens soon after the page is on the default branch, and once a day for repositories that send no webhook. Editors see a small **sorted by AI** on the page and **AI** beside it in the sidebar. **Confirm** the topic or choose another one, and the mark goes away.
  - The AI never changes a page whose topic a person chose, or one a person set back to **Not sorted yet**. When you delete a topic, its pages count as new again.
  - A page that fits no topic stays under **Not sorted yet**. The AI looks at it again when its text or the topic list changes.
  - **Half fits.** When the AI finds no good topic for a page, it takes the closest one and says so: **only half fits** on the page, **AI?** in the sidebar. Confirm the topic or choose another one.
  - **Suggestions for the topics.** When at least two pages fit nowhere well, or a topic has more than 12 pages, the AI checks whether a new topic or a split would help a reader. If so, editors see **Topic suggestion waits: review it** in the Wiki sidebar. The review gives the reason, the topics before and after, and for each page the topic it is in now. Pages a person sorted are marked. Approve all of it, change it, or drop it. No page moves before you approve, and one suggestion waits at a time.
  - A suggestion you drop stays away until its pages or topics change clearly: at least half of the pages are new, renamed or much longer or shorter, or the topic is renamed or has grown by half. The same goes for a page you leave where it is.
  - When several of the pages it looks at would need the same new topic, the AI suggests that topic, unless a suggestion already waits. No topic is added before you approve.
  - A map admin switches this off with **More > Sort new pages with AI**, or sets `aiSortWikiPages` with the `update_map` MCP tool. A map without topics, an archived map and a map with the AI policy **No AI** are never sorted; with **Local model only**, only the local model reads the pages.
- A renamed file counts as a new page.
- AI agents use the `list_wiki_topics`, `set_page_topic`, `set_topic_first_pages` and `edit_wiki_topics` MCP tools. `get_wiki_topic_suggestion` reads the suggestion that waits. `propose_wiki_structure` asks for a proposed structure; approving it stays in the app.

### Open questions on wiki pages

Write what is not settled as a list under a heading **To confirm**, **Open questions** or **Offene Fragen**. MindBlown can put each list item to the person who knows. This is off by default. A map admin turns it on with **More > Ask people the open questions on pages**, or sets `askWikiQuestions` with the `update_map` MCP tool.

- **What counts.** One list item is one question; the points under it go along. Done items (`- [x]`) and code blocks are left out. The pages are read soon after every change and once a day, without AI.
- **The first time, nobody is asked by surprise.** A map admin sees what was found under **More > Questions on pages**, with the person each question would go to. **Send** sends them off. After that, new questions go out by themselves. When you turn the setting off and on again, or connect another repository, an admin looks first again.
- **Who is asked.** MindBlown suggests the person whose **knows about** entry on the People page fits, or who proposed or commented on that page. When it is not clear, the question is open to anyone who can edit the map. Editors change the person under **Questions on pages**. Somebody who can't open the page is never asked.
- **Where they see it.** Under **Can you help?** in the wiki, with the page and the section, and once in their daily digest (mail or Slack, as they set it). A question open to anyone is not in the digest. One person gets at most 3 at a time; the rest wait until one is answered.
- **Answering.** Type the answer, or click **I don't know** or **Ask somebody else**. Then the editors are told in their digest, and the same person is not asked that question again.
- **On the page.** A small note at the question says who was asked and since when. Editors also see the answer there.
- A question that moves on its page or is slightly reworded stays the same question. Remove it from the page or tick it off, and it is closed.
- **An answer belongs to the question as it was asked.** When the wording changes after the answer (more than upper and lower case, punctuation or spacing), the question is asked again. Editors see the earlier answer with the wording it was given to.

**The answer goes into the page.** After an answer, the map's AI drafts the change: the fact goes where it belongs, for example into the one table cell, and the question goes off the list, with its heading when nothing is left under it. Nothing is written before an editor approves it.

- An editor sees a short before and after at the question on its page, and under **Questions on pages**. **Approve** saves it like any edit of the page, so **Wiki edits need approval first** holds here too. **Edit** opens the new text first. **Drop** keeps the answer and leaves the page as it is.
- Somebody who can only view the map sees what their answer changes. An editor approves it, and is told in the digest.
- The description of the change names who answered and when, and quotes the answer.
- When the page changed since the draft, nothing is overwritten: the change is drafted again from the new text.
- When another page still states the old value, the draft names that page. It is not changed.
- There is no draft when the answer is unclear, when the AI wanted to change something the answer is not about, or when the map uses no AI. Then the editor sees question and answer side by side, with **Edit page**. After an unclear answer the editor can also ask again.

These are questions for people: they never block a ticket and never go to the fleet. AI agents use `list_wiki_questions`, `answer_wiki_question`, `decide_wiki_answer`, `set_wiki_question_person` and `send_wiki_questions`. A change an agent approves waits until a person merges it.

### One wiki for all maps of a product

A product has a **Wiki** of its own: open the product (its name in the map header, or in the map list) and click **Wiki**, or follow **Wiki of ...** in the sidebar of one of its maps. It shows the pages of every map of the product you can view, in one sidebar, with one search and one start page. The large box on the start page searches the pages of all these maps; `Cmd/Ctrl+K` or `/` puts the cursor into it. With a page open, the sidebar's box does the same. A small label on each page names its map. If a map's repository cannot be read, the wiki says which one is missing and shows the rest.

- A page opens in its own map, with the product's sidebar still beside it. Reading, editing and saving follow that map: its repository, its edit rights and its approval setting. **New page** asks which map the page goes to.
- **One topic list for all maps.** At first the pages are listed by map. The product's owner can click **Use one topic list for all maps** on the start page. The list starts with the topics the maps have, topics with the same name become one, and every page keeps its topic. From then on the maps' own Wiki tabs use this list too. Only the owner changes the list; whoever can edit a map sorts that map's pages into it. A map that joins the product later brings its topics along.
  - **Who sees the names.** The owner sees every topic. Everyone else sees a topic only when they may see a page in it. A topic marked **For the whole product** is also seen by everyone who can edit one of the maps, so they can sort pages into it.
  - **Which AI gets them.** Each map's pages are sorted by that map's own AI. It gets the name of a topic only when every map the name came from allows that AI, or when the topic is marked. Pages are never sorted automatically into a topic that came only from another map and is not marked. The same goes for the chat and for AI agents over MCP.
  - **The mark.** Topics that come from a map start without it, and so do topics the AI proposed. Topics the owner adds start with it. The owner changes it under **Edit topics**, where each unmarked topic says which maps it came from.
- **First pages of a shared topic.** Whoever can edit a map picks the first pages among that map's pages, under **Edit topics** in its Wiki tab. The product's owner puts the picks of all maps in one order under **Edit topics** of the product's wiki, for pages of maps they can edit. The product's wiki shows the first three; each map's own sidebar shows its own.
- **Give each map its own topics again** brings back every map's own list as it was before, and deletes the product's list with everything sorted into it since. A map that leaves the product also gets its own list back.
- **Suggest topics** works for the whole product as well. Each map's pages are read by that map's own AI, as far as its AI policy allows.
- New pages sort themselves into the shared list too, each map's by its own AI and setting. When a map's new pages need a new topic, only the product's owner is shown that suggestion, under **Edit topics** in that map's Wiki tab.
- AI agents pass `productId` to `list_wiki_topics`, `set_topic_first_pages` and `edit_wiki_topics`, search with `search_product_wiki`, and switch the shared list with `share_wiki_topics`. Desktop only.

### Ask about the whole product

**Ask about this product**, on the product wiki's start page, answers one question from the wikis, code and tickets of all the product's maps you can view. You don't need to know which map holds the answer. Every source names its map and opens the page there. "Is X done?" looks at the tickets of all those maps.

- **Which AI answers.** The strictest AI policy of the maps decides for the whole question: if one map allows only the local AI, the local AI answers. Maps that allow no AI are left out, and the answer says that some of the product is not covered. Only maps you can open are named.
- **What it never uses.** Maps you can't open, and files hidden from readers. That holds even if you can edit the map, because others may read the answer later.
- **Add this to the docs** writes to one map: the one with the main page on the subject, or else the one most sources came from. If that is not clear, you choose. That map's own rules and limits apply. Nothing is added when someone who can read that map can't open every map the answer used.
- **Who sees the question.** You do. A map admin sees it only if they can open every map the answer used. Each question is kept once.
- AI agents pass `productId` to `list_reader_asks`, with the same rule. Desktop only.

### Pages on the same subject

Each subject should be explained in full on one page. On the product wiki's start page, under **Pages on the same subject**, the product's owner clicks **Check for overlaps**. The AI then looks for pages, in one map or across maps, that explain the same thing. It runs in the background and lists each group with one line on what overlaps. For each group, someone who can edit the maps picks the main page and one of these:

- **Merge into the main page** first brings what only the other pages say into the main page. Then the other pages become a short summary with a link to it.
- **Only shorten the others** leaves the main page as it is.
- **Keep both**: not an overlap. The group stays away until one of its pages changes a lot.

You read the new texts and can change them before you click **Save**. Each page is saved in its own map's repository, with that map's approval setting. With a merge, the other pages stay as they are until the main page's change is live. If that change is turned down, they are not touched, and the group comes back with the reason. No page is ever deleted.

From then on the main page comes first in the sidebar and in the search, and the other pages say **Main page: ...** with a link. **Remove link**, under **Pages with a main page**, takes that away again.

- The check follows the strictest AI policy of the maps. Maps that allow no AI are left out and named. If one map allows only the local AI, the local AI does the whole check.
- You see a group, or a main page, only if you can open every page it names.
- Text of a page that is hidden from readers is never brought into a page they can see.
- AI agents use `list_wiki_overlaps`, `draft_wiki_overlap`, `decide_wiki_overlap` and `remove_wiki_main_page`. A person approves each change they save.

### Sharing files

Any node can carry **attachments** -- files you upload, or links to somewhere else -- from the Attachments section of its property panel. The **Files** view collects all of them across the map, newest first, with the node each one hangs on; click the node to jump to it in the mindmap. Filter by files or links, or search titles, URLs and node names.

Files that belong to the plan as a whole (a prospectus, an export, a spec that covers everything) go on the Files view's drop zone. They are stored on the map itself and show up as "Map" in the list. Uploaded images and videos are served under an unguessable link; anyone who has the link can open them. Every other file (PDFs, documents, spreadsheets, exports) belongs to the map it was first attached on and opens only for someone signed in who can see that map. Opening such a link without a session leads through sign-in first. Removing the file from that map makes the link stop working; pasting the link onto another map does not give that map's members access.

AI agents see the same list through the `list_attachments` MCP tool, add to it with `attach_link` and `attach_file`, and read a stored file's contents with `read_attachment` -- text files, source code, CSV/JSON and PDFs. The in-app AI assistant has the same read tool, so it can answer questions about an attached spec. Images, video and office documents are listed but not read.

[screenshot: the view picker in the toolbar with all seven view options]

---

## 10. AI features (v0.7.0)

MindBlown's AI features are opt-in enhancements built on top of the core planning loop. Nothing below runs without you clicking a button, and nothing writes to your map without a confirmation step.

### Brain-dump: prose to tree

Covered in section 2b. Paste prose, get a preview of a nested subtree, accept or discard. The fastest way to start a map from an existing document.

### Break down a task

Pick a node that feels too big to estimate. Right-click it and choose **AI Breakdown** from the context menu. A modal opens asking how many subtasks you want (2 to 15, default 5) and an optional context hint -- use that to nudge the model ("focus on backend", "skip tests", etc.). Click **Generate**.

MindBlown shows the suggestions as an editable list. Tweak any label, adjust any estimate, and click the `×` next to any suggestion you want to drop (click again to restore it). When you are happy, click **Accept N tasks** and they become real children of the node. Good for unblocking "I can tell this is big but I don't know where to start" moments.

### Calibrated estimate

Covered in section 4. The AI estimate suggestion is multiplied by your historical planned-vs-actual ratio before being shown, so the number you see already accounts for your team's optimism bias. Samples = 0 means no calibration yet, so trust the number less.

### Search the whole map

Click **Search** in the header, or press `Cmd/Ctrl+K` (or `/`) on any tab, and start typing. One list shows **wiki pages**, **files** and **tickets**, a few of each; **Show all** opens the matching tab with the search filled in. For wiki pages it lists the rest in place when no wiki page is open. A wiki page opens at the section that matches, a file opens itself, a ticket opens on the mindmap. On the phone the magnifier sits at the end of the tab bar, and **Show all** lists the rest in place.

- Any of the words counts, small typos are forgiven, and the best match comes first. Put words in "double quotes" for an exact phrase.
- Files are found by title, file name and the ticket they hang on, not by what is inside them. Tickets are found by title and description (on the phone by title only).
- You only see what you can open: wiki pages hidden from readers do not show up for readers.
- Nothing found? With edit permission you can create a wiki page by that name, and where Ask is available you can ask instead. Both need a connected repository.

Commands ("Fit to screen", "Switch to Kanban view") are in the same list, below the results.

### Semantic search

Where the map's AI offers it, the search also lists **Related tickets**: ones that mean the same in other words. Searching "login" finds a node called "user authentication" even though the word "login" does not appear in it. The index is built from node labels and descriptions and updates in the background as you edit.

### AI standup

MindBlown can generate a three-section narrative over the last N hours of activity on a map:

- **Done** -- what was completed or moved forward
- **In progress** -- what is currently being worked on
- **Blockers** -- anything flagged blocked, at risk, or behind

In v0.7.0 this is exposed through the API (`POST /api/ai/standup`) and the `ai_standup` MCP tool, but is not yet wired into the web UI. The intended use is daily standups -- point an AI agent at your map over MCP, ask for a standup, and paste the output into your team chat. See the [MCP guide](mcp-guide.md) for the tool call.

---

## 11. Collaboration

MindBlown is real-time. Multiple users can edit the same map at the same time, and their cursors appear on the canvas with their name and color so you can see where everyone is working. Changes from other users appear as they happen, without a refresh.

- **Comments** -- every node has a comment thread. Open the Comments panel from the sidebar when a node is selected. You can edit and delete your own comments.
- **Sharing** -- open the **Share dialog** from the toolbar. Invite people by email with one of three permission levels: **view**, **edit**, or **admin**. You can also generate a **public read-only link** for sharing with non-members -- handy for showing a plan to a client without setting up accounts.
- **Presence** -- cursors and selections from other users are visible as long as they are on the same map.
- **Offline (read-only)** -- when the server can't be reached, MindBlown keeps showing the maps and views you last opened, with a notice at the bottom: **Offline — read-only**. Nothing can be saved until the connection is back; **Reload** then fetches the latest data. Only what you opened while online is available, and signing out clears it. Needs an https address (or localhost).
- **View as (server admins)** -- Settings → **View as another person** shows MindBlown in the current tab the way that person sees it, for 30 minutes. It is read-only: nothing can be changed or sent in their name, they don't appear as present, and their API keys and connected accounts stay hidden. Other admins can't be viewed. Each start is logged on the server (table `view_as_sessions`). **Exit** in the notice at the bottom brings you back to your own account.

### Fleets: workers on your map

A **fleet** is a group of worker hosts (AI coding agents) that pulls ready tickets from your maps and works on them. One fleet can serve several projects; a map is connected to at most one fleet. A fleet's workers take tickets only from the maps connected to it (a worker set up to pull one map directly still can, within that map's own cap). The workers' account also needs **edit** access to each connected map, and an archived map is skipped until it is unarchived.

- **Connect a map** -- open the **Fleet** tab (or the map's **Settings**), pick a fleet in the **Fleet** picker and click **Connect**. **Create fleet…** makes a new one, owned by you, and connects the map in one step. Choose **No fleet** to disconnect; if workers hold claims on the map right now, you are asked first. Their claims stay on the tickets; the fleet just takes no new ones from this map. Moving the map to another fleet moves its claims too: they count against the new fleet's cap from then on.
- **Shares** -- when a fleet serves more than one map, each map has a **share**: how often the fleet picks it relative to the others. 1 is an equal turn; 2 means twice as often as a map with 1.
- **Who may do what** -- connecting and disconnecting needs admin on the map, and connecting needs ownership of the fleet. Only the fleet's owner sets the share; that works with edit access to the map, too. Everyone else, and the Developer and Stakeholder lenses, see which fleet a map is on but get no controls.

The map's own pull-queue knobs on the Fleet tab -- its cap, gate and policy -- still decide which tickets are handed out and how many at once. A cap of 0 holds the map even when it is connected.

- **Same files** -- the fleet does not start a ticket that changes the same files as work in flight: it takes the next ready ticket first, and the held one's Kanban card says **Same files** with "Waits for *ticket*: same files (*area*)". What a ticket in flight changes is its open PR's files, or, while it is built, its **Scopes** (in the ticket's panel: files or narrow folders, comma-separated). A ticket without scopes gets them drafted by the map's AI, marked "Scopes drafted by AI" until you edit or accept them; your own scopes are never changed. Files nearly every ticket touches (database schema and migrations, index files, lock files) do not count on their own. A P0 is never held, nor a ticket tagged `start-anyway`; you can also start a held ticket by hand. The hold ends when the other ticket is done, released, blocked, or has waited on a person for 2 hours. Switch it off with **Hold tickets on the same files as work in flight** on the Dispatch card.

- **One fleet, many projects** -- on a connected map the Fleet tab shows the fleet: its cap against the claims held across all its maps, and each map's share. The workers, the Questions and the journal show **this project** by default; switch to **All projects** to see the whole fleet, each entry labelled with its project. A worker busy on a project you can't view shows as such, without its ticket. **Fleet page →** opens the same view without a map (`?fleet=<id>`).
- **Questions one at a time** -- **Answer one at a time →** on the Questions card, or **N questions** in the header (also on the phone), opens a page that asks one question after the other: the recommendation of the last check with its reason, the evidence on a tap, and how long ago it was checked. **Yes** takes the recommendation, **Other…** picks another option or your own words, **Later** defers the question, **Discuss** talks the question through with Claude right under it (see below). The next question then slides in. From a map you get that map's questions, from the map list those of all your projects, grouped by project. Questions a check found moot are not asked, only listed at the bottom; they stay on the Questions card. Blocked tickets and tickets without a brief are questions too: a blocker takes *Fleet can fix it*, *Unblocked* or *Done*, and what you write for a missing brief becomes the ticket's description. Below the questions, **Your to-dos** lists the steps only you can do, grouped by project, each with **Done** (closes the ticket), **Later**, **Discuss** (ask Claude what is left, or whether the fleet could do it) and **Hand to…**; the title opens the ticket. Each says **Your step**, the one thing to do, and **Done means**, when to press Done. They are the ticket's `Next step (a person): …` and `Done means: …` lines at the top of its description; what is missing there, or a next step that only says where the work stands, the map's AI drafts within a few minutes from the ticket, its comments and its PR title (map setting *AI brief drafts*, and the map's AI policy). A draft says *drafted by AI*; **Edit** corrects it, and your text goes onto the ticket and is yours from then on. When the AI cannot tell what is left, the to-do says *Unclear what is left*: Discuss it, write the step yourself, or open the ticket. **Hand to…** gives the step to someone on the map, view access included: pick the person and confirm. They are assigned the ticket, hear about it (by mail at once when it is urgent, otherwise in their next digest) and find it on their My page under *Waiting for you* and in their own to-dos, where **Done** closes it. **Hand all N to…** on a project's heading hands over all its steps at once. What you handed over waits folded under **Waiting on others**, per person; **Take back** makes a step yours again and removes the assignment. They do not count as questions; the line above the counter says how many wait. A step that depends on a ticket which is not done yet (any dependency, also on a ticket in another map) is not due: it waits folded under **Not yet (N)**, each row saying *waiting for:* that ticket, with a link to it. It counts nowhere — not in "N to-dos below", not as *Needs you* on the Kanban board — and moves to Your to-dos by itself once that ticket is done. A step handed to someone while it is not due yet reaches them (their digest) only once it is due. My page's *Waiting for you* folds such steps the same way. **For a session (N)**, folded below, lists tickets a Claude session can do and the fleet cannot, because they need access the fleet lacks (ssh to a host, a signed-in browser). There is nothing for you to do on them; they are listed so that they aren't forgotten.
- **Review what was built** -- a step tagged `review` (or `parts-plan`) asks someone whether what was built matches their idea. Instead of the step's text it shows three short parts: **Your idea**, **What we built** and **How it was tested**; long ones fold behind *Read all*. They come from sections with these names in the ticket's description (as headings, or as `**Your idea:**`). A description without them is sorted into the three parts once by the map's AI, marked *Draft by AI*, with the description as written one tap below; the ticket itself is not changed. With no AI, or when the description does not say enough, the description shows as it is. **Confirm** closes the step and writes «Confirmed (name, date)» on the ticket; the idea counts as built on the My page of the person it is credited to. **Correct…** takes what is different in your own words and makes it a ticket under the step, with you as its reporter, so it also shows under *Your ideas*; the map's trust policy decides whether the fleet may start it right away or someone approves it first. The review then waits under **Not yet** as *correction in progress* and asks you again once that ticket is done (or rejected). **Later**, **Discuss** and **Hand to…** work as on any to-do. It looks the same in Your to-dos, on My page, on the Questions card, in the ticket's *Needs you* box and in the wiki's *Can you help?*. For agents: `answer_ask` with `Confirm`, or `Correction: <what is wrong>`.
- **Discuss a question** -- **Discuss** on a question opens a conversation with Claude about that one question. It starts from the question, the last check's recommendation and evidence, and the ticket, and opens with its take. Push back ("Are you sure? We connected with OAuth"), ask it to rewrite the step as a new question or to draft a message to someone. It looks things up as you -- the map, the ticket's PR, the repo files and docs, earlier decisions -- and says what it looked at. It looks up only so much per turn, then tells you what it found, what it still does not know, and what it recommends or needs from you. What only a server can show (a secret set, a service live) it cannot check itself; if you may edit the map it asks the fleet's check pass to look again, and the question shows "the check pass was asked to look again" until the new check arrives (`list_asks` shows it as RE-CHECK ASKED). The conversation ends with a **Proposed answer**: **Confirm** records it as your answer, **Not yet** keeps talking. Nothing is answered before you confirm. On one of **Your to-dos** the proposal is *Done*, *Fleet can do it*, a new next step in plain words (the to-do stays yours and reads that from then on), or later. Follows the map's AI policy; a fleet-level question (no project) opens its ticket instead.
- **Fleet keys** -- a fleet's workers sign in with a key of the fleet itself (map Settings → Fleet → Fleet keys, fleet owner only). It reaches exactly the maps connected to the fleet, with edit, and loses a map the moment it is disconnected. A key is shown once; to rotate, issue a new one, switch the workers, revoke the old one.

### Setup catalogue: what is switched on

Settings act on the **open map**, and there are many of them. The setup catalogue lists every capability, whether it is **on**, **off**, or **not available yet** (something else has to come first — the entry says what), how to switch it on (the click path) and a link straight to its panel. Ask for it with the `setup_status` tool (MCP or the AI chat; with a map id for the map and you, without one only you — each part you may read comes back, the other is named with why), or read it over REST: `GET /api/maps/:id/setup` (map admins; any other map, a missing one included, is a 403) and `GET /api/me/setup`. Each entry carries `state`, `unavailableReason`, `how` and `href` — the deep link, `/?map=<id>&settings=<anchor>` for a map's panel.

**For a map** (Settings of that map):

| Capability | Counts as on when | Settings link |
|---|---|---|
| Description | the map has a description | — (the "Set up this project" card) |
| Repository | a repository is connected and reachable | `?map=<id>&settings=repository` |
| Fleet | a fleet is connected, the map's claim cap and the fleet's own cap are above 0, and the map is not archived | `?map=<id>&settings=fleet` |
| Trusted people | at least one person or forge login is on the trust list ("everyone else waits for an approval" only when the policy asks for one) | `?map=<id>&settings=trust-policy` |
| Versions + active-version gate | a version is active and the dispatch gate names it | — (Releases view, Fleet tab) |
| Estimates | more than half of the open leaves have an estimate; not available without open leaves | — (on the nodes) |
| Fleet auto-check | the map's fleet checks blockers automatically; not available without a fleet | — (Fleet view) |
| Deploy probe | a probe URL is set, or "not deployed" | `?map=<id>&settings=deploy-probe` |
| Slack channel | at least one active Slack channel is connected; not available without a Slack bot token on the server | `?map=<id>&settings=slack-channels` |
| Approvals in the channel | a channel hears `ticket.proposed`; not available without a Slack bot token | `?map=<id>&settings=slack-channels` |

**For you** (workspace Settings):

| Capability | Counts as on when | Settings link |
|---|---|---|
| Slack link | your Slack account is linked and verified (not available without Slack on the server, like the two below) | `?settings=slack` |
| Daily digest in Slack | the digest DM is on (needs the link) | `?settings=slack` |
| Daily mail | the 08:00 mail is on | `?settings=daily-mail` |
| Answerer name | you set one (an MCP client, `answerer_name`); unset, your questions go under your first name | — |
| Muted maps | at least one map is muted for Slack DMs | `?settings=slack` |

A link like `/?map=<id>&settings=deploy-probe` opens Settings for that map — waiting for that map to open, not whichever map was open before — scrolls to the panel once it has loaded, follows it while panels above it load (about 1.5 s) and highlights it for two seconds; a personal anchor (`slack`, `daily-mail`) opens the workspace Settings. A map's anchor without `?map=` and no map open says which map setting it is instead of doing nothing. In a map's Settings, **Your setup →** switches to your own.

**Ask the AI chat** (web or Slack): "how do I set up Slack for this project?" or "why didn't my channel get the approval?" is answered from `setup_status` — which map the setting belongs to, what is off, the click path and the deep link. The chat changes something only after you say yes, and only what it can undo (estimates, say). Slack app scopes, reinstalling the app, inviting the bot, connecting a repository, Mark deployed and the trust list it only points you to; it never changes another person's settings. Small local models don't get this tool.

**On screen.** Map admins get a **Setup** tab next to the map's views, in every role lens ("Setup for <map>"): one row per map capability — ✓, ○ or – (not available yet, greyed, with the reason), what it is for, what is set or missing, how to switch it on, and **Open** into its Settings panel. Off ones come first, then the unavailable ones, on ones below in grey. A co-admin sees "Loading…" while the map's members load, and **Try again** if that fails. **Your setup** sits at the top of the workspace Settings with the personal entries; its Open links jump to the panels below. Both lists refresh after you save a setting. Once a new project's setup is finished or dismissed — in the New-map wizard or on the "Set up this project" card — a small card points at the Setup tab for a week, until you close it.

### Setup suggestions: a nudge when it would have helped

Nobody reads a settings page; a setting matters the day its absence cost you something. So MindBlown suggests one only when the data shows it would have helped — never by schedule. A sweep (every half hour, with the daily-mail timer) checks:

| Suggestion | When | Set it up | For |
|---|---|---|---|
| "N questions waited over a day for you. Get them in Slack?" | questions waited over 24 h for you — on any of your maps, one suggestion per person — and you have no verified Slack link (Slack set up on the server) | opens Settings → Slack, member ID field focused | you |
| "Merged work sat N h undeployed. Let MindBlown see what's live?" | finished outside tickets waited for a deploy past the deploy-drift alert threshold (`DEPLOY_DRIFT_ALERT_HOURS`, 2 h) and the map has no deploy probe. Not while the server's own deploy-drift check is failing (unknown is not "no drift") | opens the Deploy probe setting | map admins |
| "N finished tickets wait for a deploy. Mark deployed?" | finished outside tickets have waited over 3 days in the reporter's check (`waiting-deploy`) | Mark deployed — asks first ("asks N reporters on GitHub to check their fix"); where the deployed commit is known, only reporters whose merge is in it are asked | map admins |
| "N merged commits are not live yet" | as above, but the deploy probe or the server's own deploy drift shows merged commits not live | nothing to click — a notice | map admins |
| "Tickets wait for approval. Post them to the team channel?" | a ticket waited over 24 h for approval, Slack is set up on the server, and neither the map's channel nor a workspace-wide one hears `ticket.proposed` | ticks `ticket.proposed` on the map's channel | map admins |
| "N questions wait on the parked branch «X» … N tickets become pullable by the fleet." | blocker questions sit on a parked branch (the Questions card skips those) — one per parked branch | un-parks the branch — asks first, naming it and how many tickets it releases | the map owner |
| "Forecasts guess blind: N committed tickets have no estimate. Draft estimates with AI?" | over half of the open leaves have no estimate, the drafts would have committed work to estimate (todo / in progress, or in the active version), a forecast was read in the last 7 days, AI estimate drafts are off — and could run (a local model reachable) | switches AI estimate drafts on | map admins |

Suggestions go to people only — a fleet or agent user who created a map gets none.

They show on the **Fleet tab** (a *Suggestions* card with the admins' ones) and on the **Your steps** card (your own), and as one line each in the daily mail and the Slack digest. Each has **Set it up**, **Not now** (hidden 7 days; it comes back only if the data still shows it) and **Never**. Nothing changes until you click Set it up, and the card then says what changed. Agents: `list_suggestions` / `dismiss_suggestion`; REST: `GET /api/maps/:id/suggestions` (or `/api/me/suggestions`), `POST /api/maps/:id/suggestions/:key/dismiss` `{ choice: "not-now" | "never" }`, `POST /api/maps/:id/suggestions/:key/act`.

---

## 12. GitHub integration

MindBlown lives alongside your ticket system, not instead of it. Here is how to wire it up to a GitHub repo.

1. Open the **GitHub panel** from the sidebar.
2. Enter a GitHub personal access token, the repo **owner**, and the repo **name**, then click **Connect GitHub**. The status flips to "Connected to owner/repo" when it works.
3. You now have three operations available per node:
   - **Link to existing issue** -- paste an issue URL or number, and the node starts syncing status, assignee, and labels with that issue.
   - **Create issue from node** -- promote a leaf into a new GitHub issue. The label becomes the title; the description becomes the body; the assignee carries over.
   - **Import issues** -- pull issues from the repo into the map as a flat list of nodes, which you then drag into the right branches.

When a linked issue is closed, the node's progress goes to 100% automatically and rolls up through its ancestors. When you move an issue between columns in a linked GitHub Project, the node's status follows. The integration is bidirectional but opinionated -- MindBlown is the planning layer, GitHub is the execution layer.

Tags and labels mirror each other: a node's tags are pushed to the issue as labels, and a label change on the issue replaces the node's tags. The fleet's control tags -- `fleet-fix` and `fleet-check`, set by **Fleet can fix it** -- are MindBlown-local in the inbound direction: a label sync never removes them from a node and a label of that name never adds them; only the fleet worker drops them. So a label write the forge refused (Gitea answers 409 "the issue is already changed" when our own comment just changed the issue; MindBlown sends that write again up to three times) can no longer undo "Fleet can fix it". The same holds on Gitea and GitHub.

---

## 13. Keyboard shortcuts reference

Shortcuts that apply on the mindmap canvas (when a node is selected and you are not editing its label):

| Shortcut        | Action                                         |
|-----------------|------------------------------------------------|
| `Tab`           | Create a child under the selected node        |
| `Enter`         | Create a sibling of the selected node         |
| `F2`            | Rename the selected node                      |
| `Delete` / `Backspace` | Delete the selected node(s)             |
| `Space`         | Collapse or expand the subtree                 |
| `Escape`        | Drill up one level, or clear selection         |
| Arrow Left      | Select parent                                  |
| Arrow Right     | Select first child                             |
| Arrow Up        | Select previous sibling                        |
| Arrow Down      | Select next sibling                            |
| `Cmd/Ctrl+A`    | Select all nodes                               |
| `Cmd/Ctrl+0`    | Fit the map to the screen                      |
| `Cmd/Ctrl+Shift+Up`   | Collapse all — only the first level stays open |
| `Cmd/Ctrl+Shift+Down` | Expand all                              |

Global shortcuts (work anywhere in the app):

| Shortcut        | Action                                         |
|-----------------|------------------------------------------------|
| `Cmd/Ctrl+K`    | Search wiki pages, files and tickets; run commands |
| `Q`             | Open quick-add from anywhere                    |
| `Escape`        | Close any open dialog                           |

Quick-add parses natural language: type `Design homepage due Friday p1 @sarah` and MindBlown creates a node with the label "Design homepage", a due date of Friday, priority P1, and Sarah as the assignee.

---

## 14. Where to go next

You have the loop. From here:

- [MCP guide](mcp-guide.md) -- expose your MindBlown maps to Claude, Cursor, or any MCP-capable AI agent. Covers all the tools, resources, and example conversations.
- [API reference](api-reference.md) -- REST endpoints for custom integrations and scripts.
- [Self-hosting guide](self-hosting.md) -- deploy MindBlown on your own infrastructure.
- [Product vision](product-vision.md) -- the "why" behind the tool and the competitive landscape.
- [README](../README.md) -- feature catalog and quick start.

The planning loop in one sentence: **map the work, estimate the leaves, update progress, watch health propagate, let the schedule emerge.** Everything else is a view onto that loop. Have fun.
