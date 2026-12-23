/**
 * Wiki topics: the map's own ordered topic list, and the topic of each wiki
 * page. View on the map reads them, edit changes them. An agent can have
 * the map's AI propose the structure of a wiki that has none
 * (propose_wiki_structure); the approval is a person's, in the Wiki tab.
 */
import { z } from 'zod';
import { canHaveWikiTopic, isWikiPagePath, WIKI_TOPIC_NAME_MAX, WIKI_UNSORTED, type WikiTopic } from '@mindblown/core';
import { defineTool } from '../spec.js';

const listText = (topics: WikiTopic[]) => (topics.length > 0 ? `The topics now:\n${topics.map((t, i) => `${i + 1}. ${t.name} [id: ${t.id}]`).join('\n')}` : 'The map has no topics now.');

export const listWikiTopicsTool = defineTool({
  name: 'list_wiki_topics',
  description: `The map's wiki topics in their order, with id and pages, as the Wiki sidebar groups them; pages without a topic come last under "${WIKI_UNSORTED}". "(sorted by AI)", shown to callers with edit: the map's AI chose the topic and nobody has confirmed it. Change a page's topic with set_page_topic, the list with edit_wiki_topics.`,
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const { docs, topics = [] } = await backend.listRepoDocs(mapId);
    if (topics.length === 0) return 'This map has no wiki topics: its pages are grouped by folder. Add topics with edit_wiki_topics.';
    const sortable = docs.filter((d) => canHaveWikiTopic(d.path));
    const has = new Set(topics.map((t) => t.id));
    const pages = (list: typeof docs) => (list.length > 0 ? list.map((d) => `   - ${d.path}${d.topicByAi ? ' (sorted by AI)' : ''}`).join('\n') : '   (no pages)');
    // Root-level Markdown without a topic is not a page of the wiki, except the README.
    const unsorted = sortable.filter((d) => !(d.topicId && has.has(d.topicId)) && (isWikiPagePath(d.path) || /^readme\./i.test(d.path)));
    return [
      ...topics.map((t, i) => `${i + 1}. ${t.name} [id: ${t.id}]\n${pages(sortable.filter((d) => d.topicId === t.id))}`),
      ...(unsorted.length > 0 ? [`${WIKI_UNSORTED}\n${pages(unsorted)}`] : []),
    ].join('\n');
  },
});

export const setPageTopicTool = defineTool({
  name: 'set_page_topic',
  description:
    'Put one wiki page under a topic, or take its topic away. A page has one topic or none; the file itself is not touched. The AI that sorts new pages changes neither a topic set here nor "no topic" set here. Setting the topic a page already has confirms it. Works for pages under docs/ and Markdown files at the top of the repo. Needs edit permission on the map.',
  schema: {
    mapId: z.string().describe('The map ID'),
    path: z.string().min(1).describe('Repo-relative path of the page, as list_docs prints it'),
    topicId: z.string().min(1).nullable().describe(`The topic's id from list_wiki_topics; null = no topic ("${WIKI_UNSORTED}")`),
  },
  handler: async (backend, { mapId, path, topicId }) => {
    const res = await backend.setWikiPageTopic(mapId, path, topicId);
    return res.topic ? `${res.path} is now under "${res.topic.name}".` : `${res.path} has no topic now ("${WIKI_UNSORTED}").`;
  },
});

export const editWikiTopicsTool = defineTool({
  name: 'edit_wiki_topics',
  description: `Change the map's wiki topic list, one change per call: "add" (name) puts a new topic at the end, "rename" (topicId, name), "move" (topicId, position; 1 = first), "delete" (topicId). Deleting a topic never deletes a page: its pages go to "${WIKI_UNSORTED}". Every reader sees the change at once. Needs edit permission on the map.`,
  schema: {
    mapId: z.string().describe('The map ID'),
    action: z.enum(['add', 'rename', 'move', 'delete']),
    topicId: z.string().optional().describe('The topic to change (from list_wiki_topics); not for add'),
    name: z.string().max(WIKI_TOPIC_NAME_MAX).optional().describe('For add and rename: a short name, e.g. "How it works"'),
    position: z.number().int().min(1).optional().describe('For move: the new place in the list, 1 = first'),
  },
  handler: async (backend, { mapId, action, topicId, name, position }) => {
    if (action === 'add') {
      if (!name) throw new Error('add needs a name');
      return listText(await backend.addWikiTopics(mapId, [name]));
    }
    if (!topicId) throw new Error(`${action} needs a topicId (from list_wiki_topics)`);
    if (action === 'delete') return listText(await backend.deleteWikiTopic(mapId, topicId));
    if (action === 'rename') {
      if (!name) throw new Error('rename needs a name');
      return listText(await backend.updateWikiTopic(mapId, topicId, { name }));
    }
    if (position === undefined) throw new Error('move needs a position');
    return listText(await backend.updateWikiTopic(mapId, topicId, { position }));
  },
});

export const proposeWikiStructureTool = defineTool({
  name: 'propose_wiki_structure',
  description:
    'The Wiki setup card\'s "Propose a structure": the map\'s AI reads the wiki pages and proposes what the map has none of — up to 8 topics with the pages sorted into them, and 2 to 5 "Start here" pages with a reason each. Topics and pins that exist are kept. Changes nothing: the proposal waits until a person reviews and approves it in the Wiki tab (More > Edit topics). One that already waits comes back as it is. Takes up to two minutes. Needs edit permission and a map whose AI policy allows a model.',
  schema: {
    mapId: z.string().describe('The map ID'),
  },
  handler: async (backend, { mapId }) => {
    const s = await backend.proposeWikiStructure(mapId);
    if (!s) return 'Nothing is left to propose: the wiki was set up in the meantime.';
    const pages = (topic: string | null) => s.pages.filter((p) => p.topic === topic).map((p) => `   - ${p.path}`);
    const topics = s.topics.map((t, i) => [`${i + 1}. ${t}`, ...pages(t)].join('\n'));
    const unsorted = pages(null);
    return [
      'Proposed, nothing is changed yet. A person approves it in the Wiki tab: More > Edit topics.',
      ...(s.pages.length > 0 ? ['', 'Topics:', ...topics, ...(unsorted.length > 0 ? [`${WIKI_UNSORTED}\n${unsorted.join('\n')}`] : [])] : []),
      ...(s.startHere.length > 0
        ? ['', 'Start here:', ...s.startHere.map((p, i) => `${i + 1}. ${p.path}${p.reason ? ` — ${p.reason}` : ''}${p.readerHidden ? ` (view-only readers don't see this page: ${p.readerHidden})` : ''}`)]
        : []),
    ].join('\n');
  },
});

export const wikiTopicTools = [listWikiTopicsTool, setPageTopicTool, editWikiTopicsTool, proposeWikiStructureTool];
