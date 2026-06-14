import { getProject, listProjects, putProject, removeProject } from "./storage.js";

const LEGACY_STORAGE_KEY = "open-canvas-studio.project.v1";
const CURRENT_PROJECT_KEY = "open-canvas-studio.current-project";
const WORKFLOWS_KEY = "open-canvas-studio.workflows";
const CONNECTIONS_VISIBLE_KEY = "open-canvas-studio.connections-visible";
const WORLD_WIDTH = 4000;
const WORLD_HEIGHT = 3000;
const NODE_WIDTH = 272;
const AI_TEXT_NODE_WIDTH = 590;

const viewport = document.getElementById("viewport");
const world = document.getElementById("world");
const nodesLayer = document.getElementById("nodes");
const connectionsSvg = document.getElementById("connections");
const inspector = document.getElementById("inspector");
const emptyState = document.getElementById("emptyState");
const projectNameInput = document.getElementById("projectName");
const saveState = document.getElementById("saveState");
const zoomLabel = document.getElementById("zoomLabel");
const toast = document.getElementById("toast");
const modalOverlay = document.getElementById("modalOverlay");
const modalTitle = document.getElementById("modalTitle");
const modalBody = document.getElementById("modalBody");
const dockPanel = document.getElementById("dockPanel");
const dockPanelTitle = document.getElementById("dockPanelTitle");
const dockPanelBody = document.getElementById("dockPanelBody");
const taskCount = document.getElementById("taskCount");
const pageTabs = document.getElementById("pageTabs");
const minimap = document.getElementById("minimap");
const minimapNodes = document.getElementById("minimapNodes");
const minimapView = document.getElementById("minimapView");
const selectionBox = document.getElementById("selectionBox");

let currentProjectId = localStorage.getItem(CURRENT_PROJECT_KEY) || id("project");
let state = createInitialState();
let selectedNodeId = null;
let selectedNodeIds = new Set();
let selectedEdgeId = null;
let dragState = null;
let resizeState = null;
let panState = null;
let selectionState = null;
let connectionDraft = null;
let spaceHeld = false;
let history = [];
let future = [];
let saveTimer = null;
let toastTimer = null;
let copiedNodes = [];
let copiedEdges = [];
let connectionsVisible = localStorage.getItem(CONNECTIONS_VISIBLE_KEY) !== "false";
let openTextModelMenuNodeId = null;
let openSlashMenuNodeId = null;
let slashMenuIndex = 0;
let slashSubmenuOpen = false;
const taskControllers = new Map();

function createInitialState() {
  const pageId = id("page");
  return {
    version: 1,
    name: "未命名项目",
    createdAt: new Date().toISOString(),
    view: { x: 80, y: 60, zoom: 1 },
    nodes: [],
    edges: [],
    tasks: [],
    activePageId: pageId,
    pages: [{ id: pageId, name: "画布 1", nodes: [], edges: [], view: { x: 80, y: 60, zoom: 1 } }],
  };
}

function loadLegacyState() {
  try {
    const value = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY));
    return normalizeState(value);
  } catch {
    return null;
  }
}

function normalizeState(value) {
  if (!value || typeof value !== "object") return null;
  const legacyNodes = Array.isArray(value.nodes) ? value.nodes.map(normalizeNode).filter(Boolean) : [];
  const legacyEdges = Array.isArray(value.edges) ? value.edges.map(normalizeEdge).filter(Boolean) : [];
  const fallbackPageId = id("page");
  const pages = Array.isArray(value.pages) && value.pages.length ? value.pages.map((page, index) => {
    const nodes = Array.isArray(page.nodes) ? page.nodes.map(normalizeNode).filter(Boolean) : [];
    const edges = Array.isArray(page.edges) ? page.edges.map(normalizeEdge).filter(Boolean) : [];
    hydrateEdgeMetadata(edges, nodes);
    return {
      id: String(page.id || id("page")), name: String(page.name || `画布 ${index + 1}`), nodes, edges,
      view: { x: Number(page.view?.x) || 0, y: Number(page.view?.y) || 0, zoom: clamp(Number(page.view?.zoom) || 1, 0.3, 2) },
    };
  }) : [{ id: fallbackPageId, name: "画布 1", nodes: legacyNodes, edges: legacyEdges, view: value.view || { x: 80, y: 60, zoom: 1 } }];
  pages.forEach((page) => hydrateEdgeMetadata(page.edges, page.nodes));
  const activePageId = pages.some((page) => page.id === value.activePageId) ? value.activePageId : pages[0].id;
  const activePage = pages.find((page) => page.id === activePageId);
  return {
    version: 1,
    name: String(value.name || "未命名项目"),
    createdAt: String(value.createdAt || new Date().toISOString()),
    view: structuredClone(activePage.view),
    nodes: structuredClone(activePage.nodes),
    edges: structuredClone(activePage.edges),
    tasks: Array.isArray(value.tasks) ? value.tasks.filter((task) => task?.id) : [],
    activePageId,
    pages,
  };
}

function normalizeEdge(edge) {
  if (!edge?.id || !(edge.source || edge.sourceId) || !(edge.target || edge.targetId)) return null;
  return {
    id: String(edge.id),
    source: String(edge.source || edge.sourceId),
    target: String(edge.target || edge.targetId),
    inputKind: String(edge.inputKind || ""),
    refSlot: String(edge.refSlot || edge.targetHandle || ""),
    createdAt: String(edge.createdAt || ""),
  };
}

function hydrateEdgeMetadata(edges, nodes) {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of edges) {
    const source = nodeMap.get(edge.source);
    const target = nodeMap.get(edge.target);
    if (!source || !target) continue;
    edge.inputKind ||= nodeOutputKind(source);
    edge.refSlot ||= resolveRefSlotForEdges(target, edge.inputKind, edges, edge.id);
    edge.createdAt ||= new Date(0).toISOString();
  }
  return edges;
}

function normalizeNode(node) {
  if (!node?.id || !["text", "image", "video", "prompt", "ai-text", "ai-image", "ai-video", "ai-audio", "audio", "collage", "slideshow", "storyboard-script"].includes(node.type)) return null;
  const content = String(node.content || "");
  const isAiText = node.type === "ai-text";
  return {
    id: String(node.id),
    type: node.type,
    x: Number(node.x) || 0,
    y: Number(node.y) || 0,
    width: node.type === "ai-text" ? clamp(Number(node.width) || AI_TEXT_NODE_WIDTH, 260, 1200) : 0,
    height: node.type === "ai-text" ? clamp(Number(node.height) || 286, 286, 1200) : 0,
    title: String(node.title || nodeTypeLabel(node.type)),
    content,
    prompt: String(node.prompt ?? (isAiText && node.status !== "success" ? content : "")),
    outputText: String(node.outputText ?? (isAiText && node.status === "success" ? content : "")),
    mediaUrl: String(node.mediaUrl || ""),
    fileName: String(node.fileName || ""),
    provider: String(node.provider || "openai"),
    model: String(node.model || defaultModel(node.type)),
    status: String(node.status || "idle"),
    error: String(node.error || ""),
    columns: clamp(Number(node.columns) || 2, 1, 6),
    gap: clamp(Number(node.gap) || 16, 0, 96),
    background: String(node.background || "#ffffff"),
    slideDuration: clamp(Number(node.slideDuration) || 2, 0.25, 30),
    outputWidth: clamp(Number(node.outputWidth) || 1280, 320, 3840),
    outputHeight: clamp(Number(node.outputHeight) || 720, 240, 2160),
    imageSize: String(node.imageSize || "1024x1024"),
    imageQuality: String(node.imageQuality || "auto"),
    batchCount: clamp(Number(node.batchCount) || 1, 1, 8),
  };
}

function snapshot() {
  syncActivePage();
  return JSON.stringify(state);
}

function syncActivePage() {
  const page = state.pages?.find((item) => item.id === state.activePageId);
  if (!page) return;
  page.nodes = structuredClone(state.nodes);
  page.edges = structuredClone(state.edges);
  page.view = structuredClone(state.view);
}

function commit(previousSnapshot) {
  if (previousSnapshot && previousSnapshot !== snapshot()) {
    history.push(previousSnapshot);
    if (history.length > 80) history.shift();
    future = [];
  }
  scheduleSave();
  render();
}

function scheduleSave() {
  saveState.textContent = "保存中...";
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(async () => {
    try {
      await saveCurrentProject();
      saveState.textContent = "已保存";
    } catch {
      saveState.textContent = "保存失败";
      showToast("项目保存失败，请检查浏览器存储权限");
    }
  }, 250);
}

async function saveCurrentProject() {
  const record = {
    id: currentProjectId,
    name: state.name,
    updatedAt: new Date().toISOString(),
    createdAt: state.createdAt || new Date().toISOString(),
    data: JSON.parse(snapshot()),
  };
  try {
    await putProject(record);
  } catch (error) {
    if (error.code !== "PROJECT_CONFLICT") throw error;
    currentProjectId = id("project");
    state.name = `${state.name} 冲突副本`;
    state.createdAt = new Date().toISOString();
    await putProject({
      id: currentProjectId, name: state.name, createdAt: state.createdAt,
      updatedAt: new Date().toISOString(), data: JSON.parse(snapshot()),
    });
    projectNameInput.value = state.name;
    showToast("检测到远端更新，本地内容已保存为冲突副本");
  }
  localStorage.setItem(CURRENT_PROJECT_KEY, currentProjectId);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("show"), 1800);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function id(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function nodeTypeLabel(type) {
  return {
    text: "注释", image: "图片素材", video: "视频素材", prompt: "提示词",
    "ai-text": "AI 文本", "ai-image": "AI 图像", "ai-video": "AI 视频", "ai-audio": "AI 音频", audio: "音频", collage: "智能拼图", slideshow: "图转视频",
    "storyboard-script": "分镜脚本",
  }[type] || "节点";
}

function defaultModel(type) {
  if (type === "ai-text") return "gpt-4.1-mini";
  if (type === "ai-image") return "gpt-image-1";
  if (type === "ai-video") return "video-default";
  if (type === "ai-audio") return "audio-default";
  return "";
}

function nodeWidth(node) {
  return node?.type === "ai-text" ? clamp(Number(node.width) || AI_TEXT_NODE_WIDTH, 260, 1200) : NODE_WIDTH;
}

function nodeHeight(node) {
  return node?.type === "ai-text" ? clamp(Number(node.height) || 286, 286, 1200) : 150;
}

const AI_PROVIDER_OPTIONS = {
  "ai-text": [["openai", "OpenAI 兼容接口"], ["apimart", "APIMart"], ["agnes", "Agnes AI"]],
  "ai-image": [["openai", "OpenAI 兼容接口"], ["apimart", "APIMart"]],
  "ai-video": [],
  "ai-audio": [],
};

function defaultProviderModel(type, provider) {
  if (type === "ai-text" && provider === "agnes") return "agnes-2.0-flash";
  if (type === "ai-text" && provider === "apimart") return "gpt-5.4-mini";
  if (type === "ai-image" && provider === "apimart") return "gpt-image-1";
  return defaultModel(type);
}

function providerSupportsNode(type, provider) {
  return (AI_PROVIDER_OPTIONS[type] || []).some(([value]) => value === provider);
}

function screenToWorld(clientX, clientY) {
  const rect = viewport.getBoundingClientRect();
  return {
    x: (clientX - rect.left - state.view.x) / state.view.zoom,
    y: (clientY - rect.top - state.view.y) / state.view.zoom,
  };
}

function isEditingText() {
  const active = document.activeElement;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(active?.tagName) || active?.isContentEditable;
}

function beginCanvasPan(event) {
  if (event.button !== 1 && !(event.button === 0 && spaceHeld)) return false;
  event.preventDefault();
  event.stopPropagation();
  panState = { x: event.clientX, y: event.clientY, viewX: state.view.x, viewY: state.view.y };
  viewport.classList.add("is-panning");
  viewport.setPointerCapture(event.pointerId);
  return true;
}

function clearNodeSelection() {
  selectedNodeId = null;
  selectedNodeIds.clear();
}

function selectOnlyNode(nodeId) {
  selectedNodeId = nodeId;
  selectedNodeIds = new Set(nodeId ? [nodeId] : []);
  selectedEdgeId = null;
}

function toggleNodeSelection(nodeId) {
  if (selectedNodeIds.has(nodeId)) selectedNodeIds.delete(nodeId);
  else selectedNodeIds.add(nodeId);
  selectedNodeId = selectedNodeIds.has(nodeId) ? nodeId : [...selectedNodeIds].at(-1) || null;
  selectedEdgeId = null;
}

function selectedNodes() {
  return state.nodes.filter((node) => selectedNodeIds.has(node.id));
}

function addNode(type, clientPoint = null) {
  const before = snapshot();
  const rect = viewport.getBoundingClientRect();
  const point = clientPoint
    ? screenToWorld(clientPoint.x, clientPoint.y)
    : screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  const offset = state.nodes.length % 6;
  const createdWidth = type === "ai-text" ? AI_TEXT_NODE_WIDTH : NODE_WIDTH;
  const node = {
    id: id("node"),
    type,
    x: clamp(point.x - createdWidth / 2 + offset * 18, 20, WORLD_WIDTH - createdWidth - 20),
    y: clamp(point.y - 80 + offset * 18, 20, WORLD_HEIGHT - 220),
    width: type === "ai-text" ? AI_TEXT_NODE_WIDTH : 0,
    height: type === "ai-text" ? 286 : 0,
    title: nodeTypeLabel(type),
    content: type === "prompt" ? "描述你希望生成的内容..." : "",
    prompt: "",
    outputText: "",
    mediaUrl: "",
    fileName: "",
    provider: "openai",
    model: defaultModel(type),
    status: "idle",
    error: "",
    columns: 2,
    gap: 16,
    background: "#ffffff",
    slideDuration: 2,
    outputWidth: 1280,
    outputHeight: 720,
    imageSize: "1024x1024",
    imageQuality: "auto",
    batchCount: 1,
  };
  state.nodes.push(node);
  selectOnlyNode(node.id);
  commit(before);
  return node;
}

function deleteNode(nodeId) {
  const before = snapshot();
  state.nodes = state.nodes.filter((node) => node.id !== nodeId);
  state.edges = state.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId);
  selectedNodeIds.delete(nodeId);
  if (selectedNodeId === nodeId) selectedNodeId = [...selectedNodeIds].at(-1) || null;
  commit(before);
}

function deleteSelectedNodes() {
  if (!selectedNodeIds.size) return;
  const before = snapshot();
  const ids = new Set(selectedNodeIds);
  state.nodes = state.nodes.filter((node) => !ids.has(node.id));
  state.edges = state.edges.filter((edge) => !ids.has(edge.source) && !ids.has(edge.target));
  clearNodeSelection();
  commit(before);
}

function deleteEdge(edgeId) {
  const before = snapshot();
  state.edges = state.edges.filter((edge) => edge.id !== edgeId);
  if (selectedEdgeId === edgeId) selectedEdgeId = null;
  commit(before);
}

function duplicateNode(nodeId, offset = 32) {
  const source = state.nodes.find((node) => node.id === nodeId);
  if (!source) return;
  const before = snapshot();
  const copy = structuredClone(source);
  copy.id = id("node");
  copy.title = `${source.title} 副本`;
  copy.x = clamp(source.x + offset, 0, WORLD_WIDTH - NODE_WIDTH);
  copy.y = clamp(source.y + offset, 0, WORLD_HEIGHT - 180);
  copy.status = "idle";
  copy.error = "";
  state.nodes.push(copy);
  selectOnlyNode(copy.id);
  commit(before);
}

function duplicateSelectedNodes(offset = 32) {
  const sources = selectedNodes();
  if (!sources.length) return;
  const before = snapshot();
  const idMap = new Map();
  const copies = sources.map((source) => {
    const copy = structuredClone(source);
    copy.id = id("node");
    idMap.set(source.id, copy.id);
    copy.title = `${source.title} 副本`;
    copy.x = clamp(source.x + offset, 0, WORLD_WIDTH - NODE_WIDTH);
    copy.y = clamp(source.y + offset, 0, WORLD_HEIGHT - 180);
    copy.status = "idle";
    copy.error = "";
    return copy;
  });
  const edges = state.edges.filter((edge) => idMap.has(edge.source) && idMap.has(edge.target)).map((edge) => ({
    ...structuredClone(edge), id: id("edge"), source: idMap.get(edge.source), target: idMap.get(edge.target),
    createdAt: new Date().toISOString(),
  }));
  state.nodes.push(...copies);
  state.edges.push(...edges);
  selectedNodeIds = new Set(copies.map((node) => node.id));
  selectedNodeId = copies.at(-1)?.id || null;
  selectedEdgeId = null;
  commit(before);
}

function copySelectedNodes() {
  copiedNodes = structuredClone(selectedNodes());
  const ids = new Set(copiedNodes.map((node) => node.id));
  copiedEdges = structuredClone(state.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)));
  if (copiedNodes.length) showToast(`已复制 ${copiedNodes.length} 个节点`);
}

function pasteCopiedNodes(clientPoint = null) {
  if (!copiedNodes.length) return;
  const before = snapshot();
  const idMap = new Map();
  let dx = 40;
  let dy = 40;
  if (clientPoint) {
    const point = screenToWorld(clientPoint.x, clientPoint.y);
    const minX = Math.min(...copiedNodes.map((node) => node.x));
    const minY = Math.min(...copiedNodes.map((node) => node.y));
    const maxX = Math.max(...copiedNodes.map((node) => node.x + NODE_WIDTH));
    const maxY = Math.max(...copiedNodes.map((node) => node.y + 180));
    dx = point.x - (minX + maxX) / 2;
    dy = point.y - (minY + maxY) / 2;
  }
  const copies = copiedNodes.map((source) => {
    const copy = structuredClone(source);
    copy.id = id("node");
    idMap.set(source.id, copy.id);
    copy.x = clamp(copy.x + dx, 0, WORLD_WIDTH - NODE_WIDTH);
    copy.y = clamp(copy.y + dy, 0, WORLD_HEIGHT - 180);
    copy.status = "idle";
    copy.error = "";
    return copy;
  });
  const edges = copiedEdges.map((edge) => ({
    ...structuredClone(edge), id: id("edge"), source: idMap.get(edge.source), target: idMap.get(edge.target),
    createdAt: new Date().toISOString(),
  })).filter((edge) => edge.source && edge.target);
  state.nodes.push(...copies);
  state.edges.push(...edges);
  selectedNodeIds = new Set(copies.map((node) => node.id));
  selectedNodeId = copies.at(-1)?.id || null;
  selectedEdgeId = null;
  copiedNodes = structuredClone(copies);
  copiedEdges = structuredClone(edges);
  commit(before);
}

function cutSelectedNodes() {
  if (!selectedNodeIds.size) return;
  copySelectedNodes();
  deleteSelectedNodes();
  showToast("节点已剪切");
}

function updateNode(nodeId, patch, record = true) {
  const before = record ? snapshot() : null;
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node) return;
  Object.assign(node, patch);
  commit(before);
}

function updateNodeLive(nodeId, patch) {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node) return;
  Object.assign(node, patch);
  renderNodes();
  renderEdges();
  scheduleSave();
}

function finishLiveEdit(before) {
  if (before && before !== snapshot()) {
    history.push(before);
    if (history.length > 80) history.shift();
    future = [];
  }
  render();
}

function render() {
  projectNameInput.value = state.name;
  world.style.transform = `translate(${state.view.x}px, ${state.view.y}px) scale(${state.view.zoom})`;
  viewport.style.setProperty("--grid-x", `${state.view.x % (24 * state.view.zoom)}px`);
  viewport.style.setProperty("--grid-y", `${state.view.y % (24 * state.view.zoom)}px`);
  zoomLabel.textContent = `${Math.round(state.view.zoom * 100)}%`;
  const zoomSlider = document.getElementById("zoomSlider");
  if (zoomSlider) zoomSlider.value = String(Math.round(state.view.zoom * 100));
  emptyState.hidden = state.nodes.length > 0;
  renderNodes();
  renderEdges();
  renderInspector();
  renderMinimap();
  renderPageTabs();
  document.getElementById("undoBtn").disabled = history.length === 0;
  document.getElementById("redoBtn").disabled = future.length === 0;
  document.getElementById("arrangeBtn").disabled = selectedNodeIds.size < 2;
  taskCount.textContent = String(state.tasks.filter((task) => task.status === "running").length);
}

function renderPageTabs() {
  pageTabs.replaceChildren();
  for (const page of state.pages || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `page-tab${page.id === state.activePageId ? " active" : ""}`;
    const label = document.createElement("span");
    label.className = "page-tab-label";
    label.textContent = page.name;
    button.appendChild(label);
    button.addEventListener("click", () => switchPage(page.id));
    if (state.pages.length > 1) {
      const close = document.createElement("span");
      close.className = "page-tab-close";
      close.textContent = "×";
      close.title = "删除画布页面";
      close.addEventListener("click", (event) => { event.stopPropagation(); deletePage(page.id); });
      button.appendChild(close);
    }
    pageTabs.appendChild(button);
  }
}

function switchPage(pageId) {
  if (pageId === state.activePageId) return;
  syncActivePage();
  const page = state.pages.find((item) => item.id === pageId);
  if (!page) return;
  state.activePageId = page.id;
  state.nodes = structuredClone(page.nodes);
  state.edges = structuredClone(page.edges);
  state.view = structuredClone(page.view);
  clearNodeSelection();
  selectedEdgeId = null;
  history = [];
  future = [];
  scheduleSave();
  render();
}

function addPage() {
  syncActivePage();
  const page = { id: id("page"), name: `画布 ${state.pages.length + 1}`, nodes: [], edges: [], view: { x: 80, y: 60, zoom: 1 } };
  state.pages.push(page);
  state.activePageId = page.id;
  state.nodes = [];
  state.edges = [];
  state.view = structuredClone(page.view);
  clearNodeSelection();
  selectedEdgeId = null;
  scheduleSave();
  render();
}

function deletePage(pageId) {
  if (state.pages.length <= 1) return;
  syncActivePage();
  const index = state.pages.findIndex((page) => page.id === pageId);
  state.pages = state.pages.filter((page) => page.id !== pageId);
  if (state.activePageId === pageId) {
    const next = state.pages[Math.max(0, index - 1)] || state.pages[0];
    state.activePageId = next.id;
    state.nodes = structuredClone(next.nodes);
    state.edges = structuredClone(next.edges);
    state.view = structuredClone(next.view);
  }
  clearNodeSelection();
  selectedEdgeId = null;
  scheduleSave();
  render();
}

function renderMinimap() {
  if (!minimapNodes || !minimapView) return;
  const width = minimap.clientWidth || 180;
  const height = minimap.clientHeight || 120;
  const scaleX = width / WORLD_WIDTH;
  const scaleY = height / WORLD_HEIGHT;
  minimapNodes.replaceChildren();
  for (const node of state.nodes) {
    const item = document.createElement("span");
    item.className = `minimap-node${selectedNodeIds.has(node.id) ? " selected" : ""}`;
    item.style.left = `${node.x * scaleX}px`;
    item.style.top = `${node.y * scaleY}px`;
    item.style.width = `${nodeWidth(node) * scaleX}px`;
    item.style.height = `${nodeHeight(node) * scaleY}px`;
    minimapNodes.appendChild(item);
  }
  const worldLeft = -state.view.x / state.view.zoom;
  const worldTop = -state.view.y / state.view.zoom;
  minimapView.style.left = `${clamp(worldLeft * scaleX, 0, width)}px`;
  minimapView.style.top = `${clamp(worldTop * scaleY, 0, height)}px`;
  minimapView.style.width = `${clamp((viewport.clientWidth / state.view.zoom) * scaleX, 8, width)}px`;
  minimapView.style.height = `${clamp((viewport.clientHeight / state.view.zoom) * scaleY, 8, height)}px`;
}

function openModal(title, content) {
  document.getElementById("modalClose").style.visibility = "visible";
  modalTitle.textContent = title;
  modalBody.replaceChildren();
  if (typeof content === "string") modalBody.innerHTML = content;
  else if (content) modalBody.appendChild(content);
  modalOverlay.hidden = false;
}

function closeModal() {
  modalOverlay.hidden = true;
  modalBody.replaceChildren();
}

function openDockPanel(title, content, sourceButton) {
  nodePalette.hidden = true;
  moreActionsMenu.hidden = true;
  dockPanelTitle.textContent = title;
  dockPanelBody.replaceChildren();
  if (content) dockPanelBody.appendChild(content);
  dockPanel.hidden = false;
  document.querySelectorAll(".toolrail .dock-btn.active").forEach((button) => button.classList.remove("active"));
  sourceButton?.classList.add("active");
}

function closeDockPanel() {
  dockPanel.hidden = true;
  dockPanelBody.replaceChildren();
  document.querySelectorAll(".toolrail .dock-btn.active").forEach((button) => button.classList.remove("active"));
}

function createMiniButton(label, action, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `mini-btn ${className}`.trim();
  button.textContent = label;
  button.addEventListener("click", action);
  return button;
}

function arrangeSelection(mode) {
  const nodes = selectedNodes();
  if (nodes.length < 2) return;
  const before = snapshot();
  const minX = Math.min(...nodes.map((node) => node.x));
  const maxX = Math.max(...nodes.map((node) => node.x));
  const minY = Math.min(...nodes.map((node) => node.y));
  const maxY = Math.max(...nodes.map((node) => node.y));
  if (mode === "left") nodes.forEach((node) => { node.x = minX; });
  if (mode === "center") {
    const center = (minX + maxX) / 2;
    nodes.forEach((node) => { node.x = center; });
  }
  if (mode === "right") nodes.forEach((node) => { node.x = maxX; });
  if (mode === "top") nodes.forEach((node) => { node.y = minY; });
  if (mode === "middle") {
    const middle = (minY + maxY) / 2;
    nodes.forEach((node) => { node.y = middle; });
  }
  if (mode === "bottom") nodes.forEach((node) => { node.y = maxY; });
  if (mode === "horizontal" && nodes.length > 2) {
    const sorted = [...nodes].sort((a, b) => a.x - b.x);
    const step = (sorted.at(-1).x - sorted[0].x) / (sorted.length - 1);
    sorted.forEach((node, index) => { node.x = sorted[0].x + step * index; });
  }
  if (mode === "vertical" && nodes.length > 2) {
    const sorted = [...nodes].sort((a, b) => a.y - b.y);
    const step = (sorted.at(-1).y - sorted[0].y) / (sorted.length - 1);
    sorted.forEach((node, index) => { node.y = sorted[0].y + step * index; });
  }
  if (mode === "grid") {
    const sorted = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x);
    const columns = Math.ceil(Math.sqrt(sorted.length));
    const gapX = NODE_WIDTH + 48;
    const gapY = 230;
    sorted.forEach((node, index) => {
      node.x = clamp(minX + (index % columns) * gapX, 0, WORLD_WIDTH - NODE_WIDTH);
      node.y = clamp(minY + Math.floor(index / columns) * gapY, 0, WORLD_HEIGHT - 180);
    });
  }
  commit(before);
}

function showArrangePanel() {
  const panel = document.createElement("div");
  panel.className = "arrange-grid";
  const actions = [
    ["左对齐", "left"], ["水平居中", "center"], ["右对齐", "right"],
    ["顶对齐", "top"], ["垂直居中", "middle"], ["底对齐", "bottom"],
    ["水平等距", "horizontal"], ["垂直等距", "vertical"], ["整理为网格", "grid"],
  ];
  for (const [label, mode] of actions) {
    const button = createMiniButton(label, () => {
      arrangeSelection(mode);
      closeModal();
    });
    button.disabled = (mode === "horizontal" || mode === "vertical") && selectedNodeIds.size < 3;
    panel.appendChild(button);
  }
  openModal(`排列 ${selectedNodeIds.size} 个节点`, panel);
}

async function showProjects() {
  const panel = document.createElement("div");
  const toolbar = document.createElement("div");
  toolbar.className = "panel-toolbar";
  const search = document.createElement("input");
  search.className = "field-input";
  search.placeholder = "搜索项目";
  const createButton = document.createElement("button");
  createButton.className = "command-btn";
  createButton.textContent = "新建项目";
  const versionsButton = document.createElement("button");
  versionsButton.className = "mini-btn";
  versionsButton.textContent = "版本历史";
  versionsButton.addEventListener("click", showProjectVersions);
  toolbar.append(search, versionsButton, createButton);
  const list = document.createElement("div");
  list.className = "project-list";
  panel.append(toolbar, list);

  let projects = await listProjects();
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    list.replaceChildren();
    for (const project of projects.filter((item) => !query || item.name.toLowerCase().includes(query))) {
      const row = document.createElement("div");
      row.className = `list-row${project.id === currentProjectId ? " active" : ""}`;
      const main = document.createElement("div");
      main.className = "list-main";
      main.innerHTML = `<div class="list-title"></div><div class="list-meta"></div>`;
      main.querySelector(".list-title").textContent = project.name;
      const nodeTotal = Array.isArray(project.data?.pages)
        ? project.data.pages.reduce((sum, page) => sum + (page.nodes?.length || 0), 0)
        : (project.data?.nodes?.length || 0);
      main.querySelector(".list-meta").textContent = `${nodeTotal} 个节点 · ${project.data?.pages?.length || 1} 个画布 · ${new Date(project.updatedAt).toLocaleString()}`;
      const actions = document.createElement("div");
      actions.className = "list-actions";
      if (project.id !== currentProjectId) {
        actions.appendChild(createMiniButton("打开", async () => {
          await saveCurrentProject();
          await loadProjectById(project.id);
          closeDockPanel();
        }));
      }
      actions.appendChild(createMiniButton("复制", async () => {
        const copyId = id("project");
        const copy = structuredClone(project.data);
        copy.name = `${project.name} 副本`;
        copy.createdAt = new Date().toISOString();
        await putProject({ id: copyId, name: copy.name, createdAt: copy.createdAt, updatedAt: new Date().toISOString(), data: copy });
        projects = await listProjects();
        draw();
      }));
      actions.appendChild(createMiniButton("分享", () => showSharePanel(project)));
      if (projects.length > 1) {
        actions.appendChild(createMiniButton("删除", async () => {
          await removeProject(project.id);
          if (project.id === currentProjectId) {
            const remaining = await listProjects();
            await loadProjectById(remaining[0].id);
          }
          projects = await listProjects();
          draw();
        }, "danger"));
      }
      row.append(main, actions);
      list.appendChild(row);
    }
  };
  search.addEventListener("input", draw);
  createButton.addEventListener("click", async () => {
    await saveCurrentProject();
    currentProjectId = id("project");
    state = createInitialState();
    history = [];
    future = [];
    clearNodeSelection();
    await saveCurrentProject();
    render();
    closeDockPanel();
  });
  draw();
  openDockPanel("画布与项目", panel, document.getElementById("projectsBtn"));
}

async function showSharePanel(project) {
  const panel = document.createElement("div");
  panel.className = "project-list";
  const note = document.createElement("p");
  note.className = "settings-note";
  note.textContent = "分享链接仅允许查看该项目及其引用素材，不包含编辑、模型配置或其他项目权限。重新生成链接会使旧链接立即失效。";
  const daysField = document.createElement("div");
  daysField.className = "field";
  const daysLabel = document.createElement("label");
  daysLabel.textContent = "有效期";
  const days = document.createElement("select");
  days.className = "field-select";
  for (const [label, value] of [["7 天", "7"], ["30 天", "30"], ["90 天", "90"], ["365 天", "365"]]) {
    const option = document.createElement("option"); option.value = value; option.textContent = label;
    if (value === "30") option.selected = true;
    days.appendChild(option);
  }
  daysField.append(daysLabel, days);
  const result = document.createElement("div");
  result.className = "share-result";
  const url = document.createElement("input");
  url.className = "field-input"; url.readOnly = true; url.placeholder = "生成后显示只读链接";
  const actions = document.createElement("div");
  actions.className = "list-actions";
  const create = createMiniButton("生成链接", async () => {
    create.disabled = true;
    try {
      const response = await fetch(`/api/shares/${encodeURIComponent(project.id)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expiresDays: Number(days.value) }),
      });
      const value = await response.json();
      if (!response.ok || !value.ok) throw new Error(value.error || "分享创建失败");
      url.value = `${location.origin}/share-view.html?token=${encodeURIComponent(value.token)}`;
      copy.disabled = false; revoke.disabled = false;
      showToast("只读分享链接已生成");
    } catch (error) { showToast(error.message); }
    finally { create.disabled = false; }
  });
  const copy = createMiniButton("复制链接", async () => {
    try { await navigator.clipboard.writeText(url.value); showToast("分享链接已复制"); }
    catch { url.select(); document.execCommand("copy"); showToast("分享链接已复制"); }
  });
  copy.disabled = true;
  const revoke = createMiniButton("撤销分享", async () => {
    const response = await fetch(`/api/shares/${encodeURIComponent(project.id)}`, { method: "DELETE" });
    if (!response.ok) return showToast("撤销失败");
    url.value = ""; copy.disabled = true; revoke.disabled = true; showToast("分享已撤销");
  }, "danger");
  revoke.disabled = true;
  actions.append(create, copy, revoke);
  result.append(url, actions);
  panel.append(note, daysField, result);
  openModal(`分享「${project.name}」`, panel);
}

async function showProjectVersions() {
  const panel = document.createElement("div");
  panel.className = "project-list";
  try {
    const response = await fetch(`/api/project-versions/${encodeURIComponent(currentProjectId)}`);
    const value = await response.json();
    if (!response.ok || !value.ok) throw new Error(value.error || `HTTP ${response.status}`);
    if (!value.versions.length) {
      panel.innerHTML = '<div class="inspector-empty"><strong>暂无历史版本</strong><span>项目发生修改后，服务器会自动保留近期版本</span></div>';
    }
    for (const version of value.versions) {
      const row = document.createElement("div");
      row.className = "list-row";
      const main = document.createElement("div");
      main.className = "list-main";
      main.innerHTML = '<div class="list-title"></div><div class="list-meta"></div>';
      main.querySelector(".list-title").textContent = version.name;
      main.querySelector(".list-meta").textContent = new Date(Number(version.createdAt) * 1000).toLocaleString();
      const restore = createMiniButton("恢复", async () => {
        const detailResponse = await fetch(`/api/project-versions/${encodeURIComponent(currentProjectId)}/${encodeURIComponent(version.id)}`);
        const detail = await detailResponse.json();
        if (!detailResponse.ok || !detail.ok) {
          showToast(detail.error || "版本读取失败");
          return;
        }
        const restored = normalizeState(detail.project.data);
        if (!restored) return;
        const before = snapshot();
        state = restored;
        clearNodeSelection();
        selectedEdgeId = null;
        commit(before);
        await saveCurrentProject();
        closeModal();
        showToast("历史版本已恢复");
      });
      row.append(main, restore);
      panel.appendChild(row);
    }
  } catch (error) {
    const empty = document.createElement("div");
    empty.className = "inspector-empty";
    const title = document.createElement("strong");
    title.textContent = "版本读取失败";
    const message = document.createElement("span");
    message.textContent = error.message;
    empty.append(title, message);
    panel.appendChild(empty);
  }
  openModal("版本历史", panel);
}

async function loadProjectById(projectId) {
  const project = await getProject(projectId);
  if (!project) return;
  currentProjectId = project.id;
  localStorage.setItem(CURRENT_PROJECT_KEY, currentProjectId);
  state = normalizeState(project.data) || createInitialState();
  history = [];
  future = [];
  clearNodeSelection();
  selectedEdgeId = null;
  render();
}

function showTasks() {
  const panel = document.createElement("div");
  const toolbar = document.createElement("div");
  toolbar.className = "panel-toolbar";
  const summary = document.createElement("div");
  summary.className = "list-meta";
  summary.textContent = `${state.tasks.length} 条任务记录`;
  const clearButton = createMiniButton("清空已完成", () => {
    const before = snapshot();
    state.tasks = state.tasks.filter((task) => task.status === "running");
    commit(before);
    showTasks();
  });
  toolbar.append(summary, clearButton);
  const list = document.createElement("div");
  list.className = "task-list";
  if (!state.tasks.length) {
    list.innerHTML = '<div class="inspector-empty"><strong>暂无任务</strong><span>生成任务会在这里显示进度和结果</span></div>';
  } else {
    for (const task of [...state.tasks].reverse()) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.dataset.taskId = task.id;
      const main = document.createElement("div");
      main.className = "list-main";
      main.innerHTML = '<div class="list-title"></div><div class="list-meta"></div>';
      main.querySelector(".list-title").textContent = task.title || "生成任务";
      const statusLabel = task.status === "running" ? `进行中 ${Math.round(task.progress || 0)}%` : task.status === "success" ? "已完成" : task.status === "cancelled" ? "已取消" : "失败";
      main.querySelector(".list-meta").textContent = `${statusLabel} · ${new Date(task.createdAt).toLocaleString()}`;
      row.appendChild(main);
      if (task.status === "running") {
        row.appendChild(createMiniButton("取消", () => cancelTask(task.id), "danger"));
      }
      list.appendChild(row);
    }
  }
  panel.append(toolbar, list);
  openDockPanel("任务中心", panel, document.getElementById("tasksBtn"));
}

function cancelTask(taskId) {
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task || task.status !== "running") return;
  const control = taskControllers.get(taskId);
  control?.controller.abort();
  if (control?.jobId || task.serverJobId) {
    fetch(`/api/jobs/${encodeURIComponent(control?.jobId || task.serverJobId)}`, { method: "DELETE" }).catch(() => {});
  }
  task.status = "cancelled";
  task.finishedAt = new Date().toISOString();
  const node = state.nodes.find((item) => item.id === task.nodeId);
  if (node?.status === "running") node.status = "idle";
  commit();
  showTasks();
  showToast("任务已取消");
}

async function runServerJob(kind, payload, task) {
  const controller = new AbortController();
  const control = { controller, jobId: "" };
  taskControllers.set(task.id, control);
  const response = await fetch("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind, payload }),
    signal: controller.signal,
  });
  const created = await response.json();
  if (!response.ok || !created.ok) throw new Error(created.error || `HTTP ${response.status}`);
  control.jobId = created.job.id;
  task.serverJobId = created.job.id;
  task.progress = created.job.progress || 0;
  scheduleSave();
  return pollServerJob(task, control);
}

function updateTaskProgress(task) {
  const row = modalBody.querySelector(`[data-task-id="${CSS.escape(task.id)}"]`);
  const meta = row?.querySelector(".list-meta");
  if (meta && task.status === "running") {
    meta.textContent = `进行中 ${Math.round(task.progress || 0)}% · ${new Date(task.createdAt).toLocaleString()}`;
  }
}

async function pollServerJob(task, control) {
  while (!control.controller.signal.aborted) {
    await new Promise((resolve) => window.setTimeout(resolve, 600));
    const statusResponse = await fetch(`/api/jobs/${encodeURIComponent(control.jobId)}`, { signal: control.controller.signal });
    const status = await statusResponse.json();
    if (!statusResponse.ok || !status.ok) throw new Error(status.error || `HTTP ${statusResponse.status}`);
    task.progress = status.job.progress || 0;
    updateTaskProgress(task);
    if (status.job.status === "success") return status.job.result;
    if (status.job.status === "failed") throw new Error(status.job.error || "任务执行失败");
    if (status.job.status === "cancelled") throw new DOMException("任务已取消", "AbortError");
  }
  throw new DOMException("任务已取消", "AbortError");
}

function applyTaskResult(task, result) {
  const node = state.nodes.find((item) => item.id === task.nodeId);
  if (!node) return;
  if (task.kind === "image") {
    node.mediaUrl = result.url || node.mediaUrl;
  } else if (task.kind === "video") {
    if (task.operation === "extract-audio") {
      const rect = viewport.getBoundingClientRect();
      addNode("audio", { x: rect.left + rect.width / 2 + 120, y: rect.top + rect.height / 2 });
      const output = state.nodes[state.nodes.length - 1];
      output.mediaUrl = result.url;
      output.title = "提取的音频";
    } else if (task.operation === "thumbnail") {
      const rect = viewport.getBoundingClientRect();
      addNode("image", { x: rect.left + rect.width / 2 + 120, y: rect.top + rect.height / 2 });
      const output = state.nodes[state.nodes.length - 1];
      output.mediaUrl = result.url;
      output.title = "视频封面";
    } else {
      node.mediaUrl = result.url || node.mediaUrl;
    }
  } else if (task.kind === "generate") {
    if (node.type === "ai-text") node.outputText = result.text || "";
    else {
      node.mediaUrl = result.url || "";
      if (node.type === "ai-image" && Array.isArray(result.urls) && result.urls.length > 1) {
        result.urls.slice(1, 8).forEach((url, index) => {
          state.nodes.push({
            id: id("node"), type: "image",
            x: clamp(node.x + NODE_WIDTH + 50 + (index % 3) * (NODE_WIDTH + 30), 20, WORLD_WIDTH - NODE_WIDTH - 20),
            y: clamp(node.y + Math.floor(index / 3) * 240, 20, WORLD_HEIGHT - 220),
            title: `批量生成 ${index + 2}`, content: "", mediaUrl: url, fileName: "",
            provider: "openai", model: "", status: "idle", error: "", columns: 2, gap: 16,
            background: "#ffffff", slideDuration: 2, outputWidth: 1280, outputHeight: 720,
            imageSize: "1024x1024", imageQuality: "auto", batchCount: 1,
          });
        });
      }
    }
  }
  node.status = "success";
}

function resumeRunningTasks() {
  for (const task of state.tasks.filter((item) => item.status === "running")) {
    if (!task.serverJobId) {
      task.status = "failed";
      task.error = "任务缺少服务端作业标识，请重新运行";
      continue;
    }
    const control = { controller: new AbortController(), jobId: task.serverJobId };
    taskControllers.set(task.id, control);
    pollServerJob(task, control).then((result) => {
      applyTaskResult(task, result);
      task.status = "success";
      task.finishedAt = new Date().toISOString();
      commit();
    }).catch((error) => {
      const node = state.nodes.find((item) => item.id === task.nodeId);
      task.status = error.name === "AbortError" ? "cancelled" : "failed";
      task.error = error.message;
      task.finishedAt = new Date().toISOString();
      if (node?.status === "running") node.status = task.status === "cancelled" ? "idle" : "failed";
      commit();
    }).finally(() => taskControllers.delete(task.id));
  }
}

function readWorkflows() {
  try {
    const workflows = JSON.parse(localStorage.getItem(WORKFLOWS_KEY)) || [];
    return workflows.filter((workflow) => Array.isArray(workflow.nodes)).map((workflow) => {
      const nodes = workflow.nodes.map(normalizeNode).filter(Boolean);
      const edges = Array.isArray(workflow.edges) ? workflow.edges.map(normalizeEdge).filter(Boolean) : [];
      hydrateEdgeMetadata(edges, nodes);
      return { ...workflow, nodes, edges, description: String(workflow.description || "") };
    });
  }
  catch { return []; }
}

function showWorkflows() {
  let workflows = readWorkflows();
  const panel = document.createElement("div");
  const toolbar = document.createElement("div");
  toolbar.className = "panel-toolbar";
  const description = document.createElement("span");
  description.className = "list-meta";
  description.textContent = selectedNodeIds.size >= 2
    ? `将保存当前选中的 ${selectedNodeIds.size} 个节点及其内部连线`
    : "先框选或多选至少 2 个节点，再创建工作流";
  const saveButton = document.createElement("button");
  saveButton.className = "command-btn";
  saveButton.textContent = "创建工作流";
  saveButton.disabled = selectedNodeIds.size < 2;
  toolbar.append(description);
  const creator = document.createElement("div");
  creator.className = "workflow-create";
  const nameInput = document.createElement("input");
  nameInput.className = "field-input";
  nameInput.placeholder = "工作流名称";
  nameInput.value = `${state.name} 工作流`;
  const descriptionInput = document.createElement("input");
  descriptionInput.className = "field-input";
  descriptionInput.placeholder = "用途说明（可选）";
  creator.append(nameInput, descriptionInput, saveButton);
  const list = document.createElement("div");
  list.className = "project-list";
  panel.append(toolbar, creator, list);
  const draw = () => {
    list.replaceChildren();
    if (!workflows.length) {
      list.innerHTML = '<div class="inspector-empty"><strong>还没有工作流</strong><span>在画布中组合节点后保存</span></div>';
      return;
    }
    for (const workflow of workflows) {
      const row = document.createElement("div");
      row.className = "list-row workflow-row";
      row.appendChild(createWorkflowPreview(workflow));
      const main = document.createElement("div");
      main.className = "list-main";
      main.innerHTML = '<div class="list-title"></div><div class="list-meta"></div>';
      main.querySelector(".list-title").textContent = workflow.name;
      const typeSummary = [...new Set(workflow.nodes.map((node) => nodeTypeLabel(node.type)))].join(" / ");
      main.querySelector(".list-meta").textContent = [
        `${workflow.nodes.length} 个节点`, `${workflow.edges.length} 条连线`, typeSummary, workflow.description,
      ].filter(Boolean).join(" · ");
      const actions = document.createElement("div");
      actions.className = "list-actions";
      actions.append(
        createMiniButton("插入", () => { insertWorkflow(workflow); closeDockPanel(); }),
        createMiniButton("复制", () => {
          const copy = structuredClone(workflow);
          copy.id = id("workflow");
          copy.name = `${workflow.name} 副本`;
          copy.createdAt = new Date().toISOString();
          workflows.unshift(copy);
          localStorage.setItem(WORKFLOWS_KEY, JSON.stringify(workflows));
          draw();
        }),
        createMiniButton("重命名", () => {
          const name = window.prompt("工作流名称", workflow.name)?.trim();
          if (!name) return;
          workflow.name = name;
          localStorage.setItem(WORKFLOWS_KEY, JSON.stringify(workflows));
          draw();
        }),
        createMiniButton("删除", () => {
          workflows = workflows.filter((item) => item.id !== workflow.id);
          localStorage.setItem(WORKFLOWS_KEY, JSON.stringify(workflows));
          draw();
        }, "danger"),
      );
      row.append(main, actions);
      list.appendChild(row);
    }
  };
  saveButton.addEventListener("click", () => {
    if (selectedNodeIds.size < 2) return showToast("请先框选或多选至少 2 个节点");
    const nodeIds = new Set(selectedNodeIds);
    const nodes = state.nodes.filter((node) => nodeIds.has(node.id));
    const edges = state.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target));
    const name = nameInput.value.trim();
    if (!name) return;
    const description = descriptionInput.value.trim();
    workflows.unshift({
      id: id("workflow"), name, description, version: 2, createdAt: new Date().toISOString(),
      nodes: structuredClone(nodes), edges: structuredClone(edges),
    });
    localStorage.setItem(WORKFLOWS_KEY, JSON.stringify(workflows));
    showToast(`已创建工作流：${name}`);
    nameInput.value = `${state.name} 工作流`;
    descriptionInput.value = "";
    draw();
  });
  draw();
  openDockPanel("工作流", panel, document.getElementById("workflowsBtn"));
}

function createWorkflowPreview(workflow) {
  const preview = document.createElement("div");
  preview.className = "workflow-preview";
  const nodes = workflow.nodes || [];
  if (!nodes.length) return preview;
  const minX = Math.min(...nodes.map((node) => Number(node.x) || 0));
  const minY = Math.min(...nodes.map((node) => Number(node.y) || 0));
  const maxX = Math.max(...nodes.map((node) => (Number(node.x) || 0) + NODE_WIDTH));
  const maxY = Math.max(...nodes.map((node) => (Number(node.y) || 0) + 180));
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const positions = new Map();
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 116 64");
  for (const node of nodes) {
    const x = 8 + (((Number(node.x) || 0) - minX) / width) * 82;
    const y = 8 + (((Number(node.y) || 0) - minY) / height) * 38;
    positions.set(node.id, { x, y });
  }
  for (const edge of workflow.edges || []) {
    const source = positions.get(edge.source);
    const target = positions.get(edge.target);
    if (!source || !target) continue;
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", `M ${source.x + 18} ${source.y + 7} C ${source.x + 30} ${source.y + 7}, ${target.x - 12} ${target.y + 7}, ${target.x} ${target.y + 7}`);
    svg.appendChild(path);
  }
  preview.appendChild(svg);
  for (const node of nodes) {
    const position = positions.get(node.id);
    const item = document.createElement("span");
    item.className = "workflow-preview-node";
    item.dataset.kind = nodeOutputKind(node);
    item.style.left = `${position.x}px`;
    item.style.top = `${position.y}px`;
    item.title = node.title;
    preview.appendChild(item);
  }
  return preview;
}

function insertWorkflow(workflow) {
  if (!workflow?.nodes?.length) return showToast("工作流内容为空");
  const before = snapshot();
  const idMap = new Map();
  const minX = Math.min(...workflow.nodes.map((node) => Number(node.x) || 0));
  const minY = Math.min(...workflow.nodes.map((node) => Number(node.y) || 0));
  const maxX = Math.max(...workflow.nodes.map((node) => (Number(node.x) || 0) + NODE_WIDTH));
  const maxY = Math.max(...workflow.nodes.map((node) => (Number(node.y) || 0) + 180));
  const rect = viewport.getBoundingClientRect();
  const center = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  const offsetX = center.x - (minX + maxX) / 2;
  const offsetY = center.y - (minY + maxY) / 2;
  const insertedIds = [];
  for (const source of workflow.nodes) {
    const newId = id("node");
    idMap.set(source.id, newId);
    insertedIds.push(newId);
    state.nodes.push({
      ...structuredClone(source), id: newId,
      x: clamp((Number(source.x) || 0) + offsetX, 0, WORLD_WIDTH - NODE_WIDTH),
      y: clamp((Number(source.y) || 0) + offsetY, 0, WORLD_HEIGHT - 180),
      status: "idle", error: "",
    });
  }
  for (const edge of workflow.edges) {
    if (idMap.has(edge.source) && idMap.has(edge.target)) {
      state.edges.push({
        ...structuredClone(edge), id: id("edge"), source: idMap.get(edge.source), target: idMap.get(edge.target),
        createdAt: new Date().toISOString(),
      });
    }
  }
  selectedNodeIds = new Set(insertedIds);
  selectedNodeId = insertedIds.at(-1) || null;
  selectedEdgeId = null;
  commit(before);
  showToast(`已插入工作流：${workflow.name}`);
}

function formatBytes(value) {
  const size = Number(value) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

async function showAssets() {
  const response = await fetch("/api/assets");
  const result = await response.json();
  if (!response.ok || !result.ok) {
    showToast(result.error || "素材库加载失败");
    return;
  }
  const panel = document.createElement("div");
  const toolbar = document.createElement("div");
  toolbar.className = "panel-toolbar";
  const search = document.createElement("input");
  search.className = "field-input";
  search.placeholder = "搜索素材";
  const count = document.createElement("span");
  count.className = "list-meta";
  count.textContent = `${result.assets.length} 个素材`;
  const favoriteFilter = createMiniButton("收藏", () => {
    favoriteOnly = !favoriteOnly;
    favoriteFilter.classList.toggle("active", favoriteOnly);
    draw();
  });
  toolbar.append(search, favoriteFilter, count);
  const grid = document.createElement("div");
  grid.className = "asset-grid";
  panel.append(toolbar, grid);
  let favoriteOnly = false;
  const updateAsset = async (asset, patch) => {
    const response = await fetch(`/api/assets/${encodeURIComponent(asset.name)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch),
    });
    const value = await response.json();
    if (!response.ok || !value.ok) throw new Error(value.error || `HTTP ${response.status}`);
    Object.assign(asset, value.asset);
  };
  const draw = () => {
    const query = search.value.trim().toLowerCase();
    grid.replaceChildren();
    const visibleAssets = result.assets.filter((item) => {
      const haystack = [item.name, item.displayName, ...(item.tags || [])].join(" ").toLowerCase();
      return (!favoriteOnly || item.favorite) && (!query || haystack.includes(query));
    }).sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.updatedAt - a.updatedAt);
    count.textContent = `${visibleAssets.length} / ${result.assets.length} 个素材`;
    for (const asset of visibleAssets) {
      const item = document.createElement("article");
      item.className = "asset-item";
      const preview = document.createElement("div");
      preview.className = "asset-preview";
      let media;
      if (asset.mime.startsWith("image/")) media = document.createElement("img");
      else if (asset.mime.startsWith("video/")) { media = document.createElement("video"); media.muted = true; }
      else if (asset.mime.startsWith("audio/")) media = document.createElement("audio");
      if (media) { media.src = asset.url; if (media.tagName !== "IMG") media.controls = true; preview.appendChild(media); }
      else preview.textContent = "FILE";
      const info = document.createElement("div");
      info.className = "asset-info";
      info.innerHTML = '<div class="list-title"></div><div class="list-meta"></div><div class="list-actions"></div>';
      info.querySelector(".list-title").textContent = asset.displayName || asset.name;
      info.querySelector(".list-meta").textContent = `${formatBytes(asset.size)}${asset.tags?.length ? ` · ${asset.tags.join(" · ")}` : ""}`;
      const actions = info.querySelector(".list-actions");
      const favorite = createMiniButton(asset.favorite ? "★" : "☆", async () => {
        try { await updateAsset(asset, { favorite: !asset.favorite }); draw(); }
        catch (error) { showToast(`收藏失败：${error.message}`); }
      }, asset.favorite ? "active" : "");
      favorite.title = asset.favorite ? "取消收藏" : "收藏";
      actions.appendChild(createMiniButton("插入", () => {
        insertAsset(asset);
        closeDockPanel();
      }));
      actions.appendChild(favorite);
      actions.appendChild(createMiniButton("编辑", async () => {
        const displayName = window.prompt("素材名称", asset.displayName || asset.name)?.trim();
        if (!displayName) return;
        const tagsValue = window.prompt("标签，用逗号分隔", (asset.tags || []).join(", "));
        if (tagsValue === null) return;
        try {
          await updateAsset(asset, { displayName, tags: tagsValue.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean) });
          draw();
        } catch (error) { showToast(`素材更新失败：${error.message}`); }
      }));
      actions.appendChild(createMiniButton("删除", async () => {
        const deletion = await fetch(`/api/assets/${encodeURIComponent(asset.name)}`, { method: "DELETE" });
        if (!deletion.ok) return showToast("素材删除失败");
        result.assets = result.assets.filter((entry) => entry.name !== asset.name);
        count.textContent = `${result.assets.length} 个素材`;
        draw();
      }, "danger"));
      item.append(preview, info);
      grid.appendChild(item);
    }
  };
  search.addEventListener("input", draw);
  draw();
  openDockPanel("素材库", panel, document.getElementById("assetsBtn"));
}

function insertAsset(asset) {
  const type = asset.mime.startsWith("image/") ? "image" : asset.mime.startsWith("video/") ? "video" : asset.mime.startsWith("audio/") ? "audio" : "text";
  addNode(type);
  const node = state.nodes[state.nodes.length - 1];
  node.mediaUrl = asset.url;
  node.fileName = asset.displayName || asset.name;
  node.title = asset.displayName || (type === "image" ? "图片素材" : type === "video" ? "视频素材" : type === "audio" ? "音频素材" : asset.name);
  commit();
}

async function showSettings() {
  let providers = {};
  let system = null;
  try {
    const [providerResponse, systemResponse] = await Promise.all([fetch("/api/providers"), fetch("/api/system")]);
    const [providerResult, systemResult] = await Promise.all([providerResponse.json(), systemResponse.json()]);
    if (providerResponse.ok && providerResult.ok) providers = providerResult.providers || {};
    if (systemResponse.ok && systemResult.ok) system = systemResult;
  } catch {}
  const definitions = [
    { id: "openai", name: "OpenAI 兼容接口", url: "https://api.openai.com/v1" },
    { id: "apimart", name: "APIMart", url: "https://api.apimart.ai" },
    { id: "agnes", name: "Agnes AI", url: "https://apihub.agnes-ai.com" },
    { id: "liblib", name: "LiblibAI 开放平台", url: "https://openapi.liblibai.cloud" },
  ];
  const panel = document.createElement("div");
  const canvasSettings = document.createElement("div");
  canvasSettings.className = "settings-canvas-controls";
  const connectionToggle = createMiniButton(connectionsVisible ? "连线：显示" : "连线：隐藏", () => {
    connectionsVisible = !connectionsVisible;
    localStorage.setItem(CONNECTIONS_VISIBLE_KEY, String(connectionsVisible));
    connectionToggle.textContent = connectionsVisible ? "连线：显示" : "连线：隐藏";
    connectionToggle.classList.toggle("active", connectionsVisible);
    renderEdges();
  }, connectionsVisible ? "active" : "");
  const canvasSettingsText = document.createElement("span");
  canvasSettingsText.className = "list-meta";
  canvasSettingsText.textContent = "复杂工作流中可临时隐藏全部连线";
  canvasSettings.append(connectionToggle, canvasSettingsText);
  panel.appendChild(canvasSettings);
  const shortcuts = document.createElement("section");
  shortcuts.className = "shortcut-settings";
  const shortcutTitle = document.createElement("strong");
  shortcutTitle.textContent = "画布快捷操作";
  const shortcutGrid = document.createElement("div");
  shortcutGrid.className = "shortcut-grid";
  const shortcutItems = [
    ["空白左键拖动", "框选节点"], ["Shift + 点击", "增减多选"],
    ["Space + 左键拖动", "平移画布"], ["鼠标中键拖动", "平移画布"],
    ["滚轮", "缩放画布"], ["Ctrl/Cmd + S", "保存项目"],
    ["Ctrl/Cmd + Z", "撤销"], ["Ctrl/Cmd + Shift + Z / Y", "重做"],
    ["Ctrl/Cmd + C / X / V", "复制 / 剪切 / 粘贴"], ["Ctrl/Cmd + A", "全选节点"],
    ["D / Delete / Backspace", "删除选择"], ["N", "新建注释"],
    ["Tab", "排列多选节点"], ["方向键 / Shift + 方向键", "移动 1 / 10 像素"],
    ["Esc", "取消选择或关闭浮层"], ["双击空白", "新建 AI 文本节点"],
  ];
  for (const [keys, action] of shortcutItems) {
    const item = document.createElement("div");
    const key = document.createElement("kbd");
    const text = document.createElement("span");
    key.textContent = keys;
    text.textContent = action;
    item.append(key, text);
    shortcutGrid.appendChild(item);
  }
  shortcuts.append(shortcutTitle, shortcutGrid);
  panel.appendChild(shortcuts);
  if (system) {
    const diagnostics = document.createElement("div");
    diagnostics.className = "system-grid";
    const values = [
      ["版本", `v${system.version}`], ["数据库", system.database === "ready" ? "正常" : "异常"],
      ["FFmpeg", system.ffmpeg ? "可用" : "未安装"], ["背景移除", system.backgroundRemoval ? "可用" : "未安装"],
      ["任务并发", `${system.activeJobs || 0} / ${system.maxConcurrentJobs || 1}`],
      ["磁盘可用", formatBytes(system.diskFree)],
    ];
    for (const [label, value] of values) {
      const item = document.createElement("div");
      item.innerHTML = '<span class="list-meta"></span><strong></strong>';
      item.querySelector(".list-meta").textContent = label;
      item.querySelector("strong").textContent = value;
      diagnostics.appendChild(item);
    }
    panel.appendChild(diagnostics);
  }
  const note = document.createElement("p");
  note.className = "settings-note";
  note.textContent = "API Key 已在服务端加密保存，前端只读取配置状态与掩码，不会返回明文。请为公网部署设置独立的管理员密码并启用 HTTPS。";
  const list = document.createElement("div");
  list.className = "provider-list";
  for (const definition of definitions) {
    const value = providers[definition.id] || {};
    const card = document.createElement("div");
    card.className = "provider-card";
    const fields = document.createElement("div");
    fields.className = "provider-fields";
    const name = document.createElement("strong");
    name.textContent = definition.name;
    const url = document.createElement("input");
    url.className = "field-input";
    url.value = value.apiUrl || definition.url;
    url.placeholder = "API 地址";
    const key = document.createElement("input");
    key.className = "field-input";
    key.type = "password";
    key.value = "";
    key.placeholder = value.configured ? `已配置：${value.maskedKey}` : definition.id === "liblib" ? "开放平台 API 凭证" : "API Key";
    fields.append(name, url, key);
    const status = document.createElement("div");
    status.className = "provider-state";
    const dot = document.createElement("span");
    dot.className = `status-dot${value.configured ? " ready" : ""}`;
    const text = document.createElement("span");
    text.textContent = value.configured ? "已配置" : "未配置";
    const saveButton = createMiniButton("保存", async () => {
      const response = await fetch(`/api/providers/${definition.id}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiUrl: url.value.trim(), apiKey: key.value.trim() }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) return showToast(result.error || "配置保存失败");
      dot.classList.toggle("ready", result.configured);
      text.textContent = result.configured ? "已配置" : "未配置";
      key.value = "";
      key.placeholder = result.configured ? "已配置，留空不会覆盖" : "API Key";
      showToast(`${definition.name} 配置已加密保存`);
    });
    const testButton = createMiniButton("测试", async () => {
      testButton.disabled = true;
      text.textContent = "测试中";
      text.title = "";
      try {
        const response = await fetch(`/api/providers/${definition.id}/test`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ apiUrl: url.value.trim(), apiKey: key.value.trim() }),
        });
        const result = await response.json();
        if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
        dot.classList.add("ready");
        text.textContent = result.message || (result.modelCount === null ? "连接成功" : `连接成功 · ${result.modelCount} 模型`);
        showToast(`${definition.name}：${text.textContent}`);
      } catch (error) {
        dot.classList.remove("ready");
        text.textContent = error.message || "连接失败";
        text.title = text.textContent;
        showToast(`${definition.name}：${error.message}`);
      } finally {
        testButton.disabled = false;
      }
    });
    status.append(dot, text, testButton, saveButton);
    card.append(fields, status);
    list.appendChild(card);
  }
  panel.append(note, list);
  openDockPanel("设置", panel, document.getElementById("settingsBtn"));
}

async function ensureAuthenticated() {
  try {
    const response = await fetch("/api/auth/status");
    const status = await response.json();
    if (!status.required || status.authenticated) return true;
    const panel = document.createElement("form");
    panel.className = "provider-fields";
    const note = document.createElement("p");
    note.className = "settings-note";
    note.textContent = "此工作台已启用访问保护，请输入管理员密码。";
    const password = document.createElement("input");
    password.className = "field-input";
    password.type = "password";
    password.placeholder = "管理员密码";
    password.autocomplete = "current-password";
    const error = document.createElement("div");
    error.className = "list-meta";
    const submit = document.createElement("button");
    submit.className = "run-btn";
    submit.type = "submit";
    submit.textContent = "登录";
    panel.append(note, password, error, submit);
    panel.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      const login = await fetch("/api/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: password.value }),
      });
      const result = await login.json();
      if (login.ok && result.ok) {
        closeModal();
        showToast("登录成功");
      } else {
        error.textContent = result.error || "登录失败";
        submit.disabled = false;
      }
    });
    openModal("登录 Open Canvas Studio", panel);
    document.getElementById("modalClose").style.visibility = "hidden";
    return false;
  } catch {
    showToast("无法连接本地服务");
    return false;
  }
}

const TEXT_MODEL_GROUPS = [
  { label: "Agnes AI", models: [{ provider: "agnes", model: "agnes-2.0-flash", label: "Agnes 2.0 Flash", badge: "AG" }] },
  { label: "OpenAI 兼容接口", models: [{ provider: "openai", model: "gpt-4.1-mini", label: "GPT-4.1 Mini", badge: "OA" }] },
  { label: "APIMart", models: [{ provider: "apimart", model: "gpt-5.4-mini", label: "GPT-5.4 Mini", badge: "AM" }] },
];

const TEXT_SLASH_PRESETS = [
  {
    icon: "🖼️", title: "反推图片提示词", desc: "根据参考图反推出中英文生图提示词", mode: "direct",
    template: `你是一名专业 AI 图像提示词反推工程师。请根据参考图片完整分析主体、人物、动作、构图、环境、光线、色彩、风格和镜头语言。最终按以下结构输出：\n\n【画面拆解】\n主体：\n景别与构图：\n人物动作：\n表情与视线：\n服装与造型：\n场景环境：\n光线：\n色彩氛围：\n风格：\n镜头与画质：\n\n【中文完整提示词】\n\n【English Prompt】\n\n【反向提示词】`,
  },
  {
    icon: "📝", title: "长篇精缩V1", desc: "一键把长篇内容精缩成短篇", mode: "insert",
    template: `{用户输入}\n\n# 对以上小说剧情文案进行大幅精简，目标篇幅为原文的 50%-70%。完整保留原文对话并确保一字不改；使用第一人称；删减环境描写和过度修饰；保留强化冲突的核心心理描写；保持原文段落与标点。禁止新增情节、分镜词和时间轴。直接输出修改后的完整小说文本。`,
  },
  {
    icon: "📝", title: "提取人物场景道具信息", desc: "提取文本中的人物、场景、道具信息", mode: "insert",
    template: `{用户输入}\n\n# 筛选以上故事里的角色（包括主要怪物）、场景以及重要道具。为每个角色输出五官相貌、脸型、发型和全身服饰的详细中文提示词；不同状态需要标注。使用 --- 分隔每个角色，先输出人设，再输出重要物品和场景，不要输出额外说明。`,
  },
  {
    icon: "🧍", title: "格式化短剧提示词", desc: "将小说一键转化为标准 AI 视频提示词脚本",
    children: [
      { icon: "📝", title: "影视级叙事分镜脚本", desc: "将小说转为标准戏剧化脚本", mode: "insert", template: `{用户输入}\n\n请转化为影视级 AI 分镜脚本。保持剧情、对话、角色和场景连续；使用专业景别与运镜术语；复杂动作拆成关键帧；每幕不超过 15 秒；补充必要音效。每幕以“第X幕 / 无字幕，无BGM”开头，使用 --- 分隔，按顺序直接输出。` },
      { icon: "📝", title: "影视级叙事分镜脚本-秒级", desc: "精确到秒的光影、运镜与音效控制", mode: "insert", template: `{用户输入}\n\n请生成精确到秒的影视级连续分镜脚本。逐段标注时间、景别、运镜、人物动作、台词、光影与音效；保持上下镜头丝滑衔接，角色映射与场景基调一致；每幕不超过 15 秒，使用 --- 分隔。` },
      { icon: "🎬", title: "Seedance2.0视频格式", desc: "按用户秒数或默认15秒输出秒级视频提示词", mode: "insert", template: `{用户输入}\n如用户指定秒数就按照用户的来，如没指定就按照15秒来写提示词，不要输出多余内容。严格按照下面格式输出提示词：\nx-xs：景别，行为\nx-xs：景别，行为\nx-xs：景别，行为` },
    ],
  },
];

function slashSelectableItems() {
  return slashSubmenuOpen ? TEXT_SLASH_PRESETS[3].children : TEXT_SLASH_PRESETS;
}

function removeSlashAtCursor(prompt) {
  const cursor = prompt.selectionStart;
  if (cursor > 0 && prompt.value[cursor - 1] === "/") {
    return prompt.value.slice(0, cursor - 1) + prompt.value.slice(cursor);
  }
  const slashIndex = prompt.value.lastIndexOf("/");
  if (slashIndex < 0) return prompt.value;
  return prompt.value.slice(0, slashIndex) + prompt.value.slice(slashIndex + 1);
}

function refocusTextPrompt(nodeId, cursor = null) {
  requestAnimationFrame(() => {
    const next = nodesLayer.querySelector(`[data-node-id="${CSS.escape(nodeId)}"] .ai-text-prompt`);
    if (!next) return;
    next.focus();
    if (cursor !== null) next.setSelectionRange(cursor, cursor);
  });
}

function applyTextSlashPreset(node, prompt, preset) {
  const withoutSlash = removeSlashAtCursor(prompt);
  openSlashMenuNodeId = null;
  slashSubmenuOpen = false;
  if (preset.mode === "direct") {
    node.prompt = withoutSlash;
    scheduleSave();
    renderNodes();
    runAiNode(node.id, preset.template);
    return;
  }
  const base = withoutSlash.trim();
  node.prompt = preset.template.replaceAll("{用户输入}", base).replaceAll("{用户输入 || 灰色背景}", base || "灰色背景");
  scheduleSave();
  renderNodes();
  requestAnimationFrame(() => nodesLayer.querySelector(`[data-node-id="${CSS.escape(node.id)}"] .ai-text-prompt`)?.focus());
}

function renderTextSlashMenu(node, prompt) {
  const menu = document.createElement("div");
  menu.className = "text-slash-menu";
  const title = document.createElement("div");
  title.className = "text-slash-header";
  title.textContent = slashSubmenuOpen ? "格式化短剧提示词" : "选择预设生成";
  menu.appendChild(title);
  const items = slashSelectableItems();
  items.forEach((preset, index) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `text-slash-item${index === slashMenuIndex ? " active" : ""}`;
    item.innerHTML = `<span class="text-slash-icon"></span><span class="text-slash-copy"><strong></strong><small></small></span><i></i>`;
    item.querySelector(".text-slash-icon").textContent = preset.icon;
    item.querySelector("strong").textContent = preset.title;
    item.querySelector("small").textContent = preset.desc;
    item.querySelector("i").textContent = preset.children ? ">" : preset.mode === "direct" ? "直接触发" : "加入提示词";
    item.addEventListener("mouseenter", () => { slashMenuIndex = index; });
    item.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (preset.children) {
        slashSubmenuOpen = true;
        slashMenuIndex = 0;
        renderNodes();
        refocusTextPrompt(node.id, prompt.selectionStart);
        return;
      }
      applyTextSlashPreset(node, prompt, preset);
    });
    menu.appendChild(item);
  });
  const custom = document.createElement("button");
  custom.type = "button";
  custom.className = "text-slash-custom";
  custom.innerHTML = "<strong>自定义预设</strong><span>管理</span><small>点击编辑或新建当前专属配置</small>";
  custom.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openSlashMenuNodeId = null;
    renderNodes();
    showToast("自定义预设管理器将在预设持久化接口完成后开放");
  });
  menu.appendChild(custom);
  return menu;
}

function textModelLabel(node) {
  return TEXT_MODEL_GROUPS.flatMap((group) => group.models).find((item) => item.provider === node.provider && item.model === node.model)
    || { label: node.model || "选择模型", badge: "AI" };
}

function renderAiTextNodeBody(node) {
  const body = document.createElement("div");
  body.className = "ai-text-node-body";

  if (node.outputText) {
    const output = document.createElement("div");
    output.className = "ai-text-output";
    output.textContent = node.outputText;
    body.appendChild(output);
  }

  const referenceCount = state.edges.filter((edge) => edge.target === node.id).length;
  const reference = document.createElement("button");
  reference.type = "button";
  reference.className = "ai-text-reference";
  reference.textContent = referenceCount ? `已连接 ${referenceCount} 个参考` : "+ 添加参考";
  reference.title = "从左侧输入端口拖入连线，或从其他节点输出端口连接";
  reference.addEventListener("click", () => showToast("请从其他节点的输出端口拖线到当前节点"));

  const prompt = document.createElement("textarea");
  prompt.className = "ai-text-prompt";
  prompt.placeholder = "输入提示词开始创作（Enter 生成，Shift+Enter 换行）";
  prompt.value = node.prompt || "";
  let editSnapshot = null;
  prompt.addEventListener("focus", () => { editSnapshot = snapshot(); });
  prompt.addEventListener("input", () => {
    node.prompt = prompt.value;
    const cursor = prompt.selectionStart;
    const shouldOpenSlash = cursor > 0 && prompt.value[cursor - 1] === "/";
    openSlashMenuNodeId = shouldOpenSlash ? node.id : null;
    slashMenuIndex = 0;
    slashSubmenuOpen = false;
    scheduleSave();
    if (shouldOpenSlash || document.querySelector(".text-slash-menu")) {
      renderNodes();
      refocusTextPrompt(node.id, cursor);
    }
  });
  prompt.addEventListener("blur", () => {
    if (editSnapshot && editSnapshot !== snapshot()) {
      history.push(editSnapshot);
      if (history.length > 80) history.shift();
      future = [];
    }
    editSnapshot = null;
  });
  prompt.addEventListener("keydown", (event) => {
    if (openSlashMenuNodeId === node.id) {
      const items = slashSelectableItems();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        slashMenuIndex = (slashMenuIndex + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        renderNodes();
        refocusTextPrompt(node.id, prompt.selectionStart);
        return;
      }
      if (event.key === "ArrowRight" && items[slashMenuIndex]?.children) {
        event.preventDefault();
        slashSubmenuOpen = true;
        slashMenuIndex = 0;
        renderNodes();
        refocusTextPrompt(node.id, prompt.selectionStart);
        return;
      }
      if (event.key === "ArrowLeft" && slashSubmenuOpen) {
        event.preventDefault();
        slashSubmenuOpen = false;
        slashMenuIndex = 3;
        renderNodes();
        refocusTextPrompt(node.id, prompt.selectionStart);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        openSlashMenuNodeId = null;
        slashSubmenuOpen = false;
        renderNodes();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const preset = items[slashMenuIndex];
        if (preset?.children) {
          slashSubmenuOpen = true;
          slashMenuIndex = 0;
          renderNodes();
          refocusTextPrompt(node.id, prompt.selectionStart);
        } else if (preset) {
          applyTextSlashPreset(node, prompt, preset);
        }
        return;
      }
    }
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    node.prompt = prompt.value;
    runAiNode(node.id);
  });

  if (openSlashMenuNodeId === node.id) body.appendChild(renderTextSlashMenu(node, prompt));

  const footer = document.createElement("div");
  footer.className = "ai-text-footer";
  const modelWrap = document.createElement("div");
  modelWrap.className = "ai-text-model-wrap";
  const model = textModelLabel(node);
  const modelButton = document.createElement("button");
  modelButton.type = "button";
  modelButton.className = "ai-text-model-button";
  modelButton.innerHTML = `<span></span><strong></strong><i>⌄</i>`;
  modelButton.querySelector("span").textContent = model.badge;
  modelButton.querySelector("strong").textContent = model.label;
  modelButton.addEventListener("click", () => {
    openTextModelMenuNodeId = openTextModelMenuNodeId === node.id ? null : node.id;
    renderNodes();
  });
  modelWrap.appendChild(modelButton);

  if (openTextModelMenuNodeId === node.id) {
    const menu = document.createElement("div");
    menu.className = "ai-text-model-menu";
    for (const group of TEXT_MODEL_GROUPS) {
      const label = document.createElement("div");
      label.className = "ai-text-model-group";
      label.textContent = group.label;
      menu.appendChild(label);
      for (const item of group.models) {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "ai-text-model-option";
        if (item.provider === node.provider && item.model === node.model) option.classList.add("selected");
        option.innerHTML = `<span></span><strong></strong><i>✓</i>`;
        option.querySelector("span").textContent = item.badge;
        option.querySelector("strong").textContent = item.label;
        option.addEventListener("click", () => {
          const before = snapshot();
          node.provider = item.provider;
          node.model = item.model;
          openTextModelMenuNodeId = null;
          commit(before);
        });
        menu.appendChild(option);
      }
    }
    modelWrap.appendChild(menu);
  }

  const status = document.createElement("span");
  status.className = `ai-text-inline-status ${node.status}`;
  status.textContent = node.status === "running" ? "生成中" : node.status === "failed" ? node.error || "生成失败" : node.status === "success" ? "已完成" : "";
  const generate = document.createElement("button");
  generate.type = "button";
  generate.className = "ai-text-generate";
  generate.title = "生成文本";
  generate.setAttribute("aria-label", "生成文本");
  generate.textContent = node.status === "running" ? "…" : "↑";
  generate.disabled = node.status === "running" || !(node.prompt || "").trim();
  generate.addEventListener("click", () => runAiNode(node.id));

  footer.append(modelWrap, status, generate);
  body.append(reference, prompt, footer);
  return body;
}

function renderNodes() {
  nodesLayer.replaceChildren();
  for (const node of state.nodes) {
    const element = document.createElement("article");
    element.className = `canvas-node${selectedNodeIds.has(node.id) ? " selected" : ""}`;
    element.dataset.nodeId = node.id;
    element.dataset.type = node.type;
    element.style.left = `${node.x}px`;
    element.style.top = `${node.y}px`;
    if (node.type === "ai-text") {
      element.style.setProperty("--node-width", `${nodeWidth(node)}px`);
      element.style.setProperty("--node-height", `${nodeHeight(node)}px`);
    }
    if (connectionDraft) {
      const validation = validateConnection(connectionDraft.source, node.id);
      element.classList.add(validation.ok ? "connection-target-valid" : "connection-target-invalid");
    }

    const head = document.createElement("header");
    head.className = "node-head";
    head.innerHTML = `<span class="node-kind"></span><span class="node-title"></span>`;
    head.querySelector(".node-title").textContent = node.title;
    const deleteButton = document.createElement("button");
    deleteButton.className = "node-delete";
    deleteButton.type = "button";
    deleteButton.title = "删除节点";
    deleteButton.textContent = "×";
    deleteButton.addEventListener("pointerdown", (event) => event.stopPropagation());
    deleteButton.addEventListener("click", () => deleteNode(node.id));
    head.appendChild(deleteButton);
    head.addEventListener("pointerdown", (event) => beginNodeDrag(event, node));

    const content = document.createElement("div");
    content.className = `node-content${!node.content && !node.mediaUrl ? " empty" : ""}`;
    if (node.type === "ai-text") {
      content.className = "node-content ai-text-content";
      content.appendChild(renderAiTextNodeBody(node));
    } else if ((node.type === "image" || node.type === "ai-image" || node.type === "collage") && node.mediaUrl) {
      const image = document.createElement("img");
      image.src = node.mediaUrl;
      image.alt = node.title;
      content.appendChild(image);
    } else if ((node.type === "video" || node.type === "ai-video" || node.type === "slideshow") && node.mediaUrl) {
      const video = document.createElement("video");
      video.src = node.mediaUrl;
      video.controls = true;
      video.preload = "metadata";
      content.appendChild(video);
    } else if ((node.type === "audio" || node.type === "ai-audio") && node.mediaUrl) {
      const audio = document.createElement("audio");
      audio.src = node.mediaUrl;
      audio.controls = true;
      audio.preload = "metadata";
      content.appendChild(audio);
    } else {
      content.textContent = node.content || (node.type === "text" ? "双击或在右侧输入注释" : node.type === "storyboard-script" ? "整理镜头、画面、台词与时长" : node.type.startsWith("ai-") ? "选择节点后填写提示词并运行" : node.type === "collage" ? "连接多个图片节点后生成拼图" : node.type === "slideshow" ? "连接图片与可选音频后生成 MP4" : "选择节点后上传文件");
    }

    const inputPort = createPort(node.id, "input");
    const outputPort = createPort(node.id, "output");
    element.append(head, content, inputPort, outputPort);
    if (node.type === "ai-text") {
      const resizeHandle = document.createElement("div");
      resizeHandle.className = "node-resize-handle";
      resizeHandle.title = "拖动调整节点大小";
      resizeHandle.setAttribute("aria-label", "调整节点大小");
      resizeHandle.addEventListener("pointerdown", (event) => beginNodeResize(event, node, element));
      element.appendChild(resizeHandle);
    }
    element.addEventListener("pointerdown", (event) => {
      if (beginCanvasPan(event)) return;
      if (event.target.closest(".port, button, video, input, textarea, select, [contenteditable='true'], .ai-text-model-menu, .node-resize-handle")) return;
      if (event.shiftKey) toggleNodeSelection(node.id);
      else selectOnlyNode(node.id);
      render();
    });
    element.addEventListener("dblclick", () => {
      selectOnlyNode(node.id);
      if (node.type === "ai-text") {
        renderNodes();
        nodesLayer.querySelector(`[data-node-id="${CSS.escape(node.id)}"] .ai-text-prompt`)?.focus();
        return;
      }
      renderInspector();
      inspector.querySelector("textarea, input")?.focus();
    });
    nodesLayer.appendChild(element);
  }
}

function createPort(nodeId, direction) {
  const port = document.createElement("button");
  port.type = "button";
  port.className = `port ${direction}`;
  port.title = direction === "output" ? "拖动创建连接" : "连接输入";
  port.addEventListener("pointerdown", (event) => {
    if (beginCanvasPan(event)) return;
    event.stopPropagation();
    if (direction === "output") beginConnection(event, nodeId);
  });
  port.addEventListener("pointerup", (event) => {
    event.stopPropagation();
    if (direction === "input") finishConnection(nodeId);
  });
  return port;
}

function beginNodeDrag(event, node) {
  if (beginCanvasPan(event)) return;
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.shiftKey) toggleNodeSelection(node.id);
  else if (!selectedNodeIds.has(node.id)) selectOnlyNode(node.id);
  if (!selectedNodeIds.size) selectOnlyNode(node.id);
  dragState = {
    id: node.id,
    startX: event.clientX,
    startY: event.clientY,
    positions: selectedNodes().map((item) => ({ id: item.id, x: item.x, y: item.y })),
    before: snapshot(),
  };
  viewport.setPointerCapture(event.pointerId);
  render();
}

function beginNodeResize(event, node, element) {
  if (event.button !== 0 || node.type !== "ai-text") return;
  event.preventDefault();
  event.stopPropagation();
  selectOnlyNode(node.id);
  const rect = element.getBoundingClientRect();
  resizeState = {
    nodeId: node.id,
    startX: event.clientX,
    startY: event.clientY,
    width: rect.width / state.view.zoom,
    height: rect.height / state.view.zoom,
    before: snapshot(),
    element,
  };
  element.classList.add("is-resizing");
  element.setPointerCapture?.(event.pointerId);
}

function beginConnection(event, nodeId) {
  const source = state.nodes.find((node) => node.id === nodeId);
  if (!source) return;
  connectionDraft = { source: nodeId, x: source.x + nodeWidth(source), y: source.y + 75 };
  event.currentTarget.setPointerCapture(event.pointerId);
  renderNodes();
}

function nodeOutputKind(node) {
  if (!node) return "";
  if (["image", "ai-image", "collage"].includes(node.type)) return "image";
  if (["video", "ai-video", "slideshow"].includes(node.type)) return "video";
  if (node.type === "audio" || node.type === "ai-audio") return "audio";
  return "text";
}

function targetAllowedKinds(node) {
  if (!node) return [];
  return {
    "ai-text": ["text", "image", "video", "audio"],
    "ai-image": ["text", "image"],
    "ai-video": ["text", "image", "video", "audio"],
    "ai-audio": ["text", "audio"],
    collage: ["image"],
    slideshow: ["image", "audio"],
    "storyboard-script": ["text", "image", "video", "audio"],
  }[node.type] || [];
}

function wouldCreateCycle(sourceId, targetId) {
  const outgoing = new Map();
  for (const edge of state.edges) {
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge.target);
  }
  const pending = [targetId];
  const visited = new Set();
  while (pending.length) {
    const nodeId = pending.pop();
    if (nodeId === sourceId) return true;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    pending.push(...(outgoing.get(nodeId) || []));
  }
  return false;
}

function resolveRefSlot(target, inputKind) {
  return resolveRefSlotForEdges(target, inputKind, state.edges);
}

function resolveRefSlotForEdges(target, inputKind, edges, ignoredEdgeId = "") {
  const existing = edges.filter((edge) => edge.id !== ignoredEdgeId && edge.target === target.id && edge.inputKind === inputKind);
  if (inputKind === "text") return "prompt";
  if (target.type === "ai-video" && inputKind === "video") return "reference-video";
  if (target.type === "ai-video" && inputKind === "audio") return "reference-audio";
  if (target.type === "slideshow" && inputKind === "audio") return "soundtrack";
  const prefix = target.type === "slideshow" ? "frame" : inputKind === "image" ? "reference-image" : "reference";
  let index = 1;
  const occupied = new Set(existing.map((edge) => edge.refSlot));
  while (occupied.has(`${prefix}-${index}`)) index += 1;
  return `${prefix}-${index}`;
}

function edgeSlotOptions(edge, target) {
  if (["prompt", "reference-video", "reference-audio", "soundtrack"].includes(edge.refSlot)) {
    return [[edge.refSlot, edge.refSlot]];
  }
  const prefix = target.type === "slideshow" ? "frame" : edge.inputKind === "image" ? "reference-image" : "reference";
  return Array.from({ length: 8 }, (_, index) => {
    const value = `${prefix}-${index + 1}`;
    return [value, `${target.type === "slideshow" ? "帧" : "参考"} ${index + 1}`];
  });
}

function validateConnection(sourceId, targetId) {
  const source = state.nodes.find((node) => node.id === sourceId);
  const target = state.nodes.find((node) => node.id === targetId);
  if (!source || !target) return { ok: false, reason: "节点不存在" };
  if (sourceId === targetId) return { ok: false, reason: "不能连接节点自身" };
  const inputKind = nodeOutputKind(source);
  if (!targetAllowedKinds(target).includes(inputKind)) return { ok: false, reason: `${nodeTypeLabel(target.type)}不接受${inputKind === "text" ? "文本" : inputKind === "image" ? "图片" : inputKind === "video" ? "视频" : "音频"}输入` };
  if (state.edges.some((edge) => edge.source === sourceId && edge.target === targetId)) return { ok: false, reason: "这两个节点已经连接" };
  if (wouldCreateCycle(sourceId, targetId)) return { ok: false, reason: "该连线会形成循环依赖" };
  return { ok: true, source, target, inputKind, refSlot: resolveRefSlot(target, inputKind) };
}

function connectNodes(sourceId, targetId) {
  const validation = validateConnection(sourceId, targetId);
  if (!validation.ok) {
    showToast(validation.reason);
    return false;
  }
  const before = snapshot();
  if (["prompt", "reference-video", "reference-audio", "soundtrack"].includes(validation.refSlot)) {
    state.edges = state.edges.filter((edge) => !(edge.target === targetId && edge.refSlot === validation.refSlot));
  }
  state.edges.push({
    id: id("edge"), source: sourceId, target: targetId,
    inputKind: validation.inputKind, refSlot: validation.refSlot, createdAt: new Date().toISOString(),
  });
  commit(before);
  return true;
}

function finishConnection(targetId) {
  if (!connectionDraft) return;
  connectNodes(connectionDraft.source, targetId);
  connectionDraft = null;
  render();
}

function renderEdges(pointer = connectionDraft?.pointer || null) {
  connectionsSvg.replaceChildren();
  connectionsSvg.classList.toggle("hidden", !connectionsVisible && !connectionDraft);
  if (!connectionsVisible && !connectionDraft) return;
  for (const edge of state.edges) {
    const source = state.nodes.find((node) => node.id === edge.source);
    const target = state.nodes.find((node) => node.id === edge.target);
    if (!source || !target) continue;
    const x1 = source.x + nodeWidth(source);
    const y1 = source.y + nodeHeight(source) / 2;
    const x2 = target.x;
    const y2 = target.y + nodeHeight(target) / 2;
    const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
    group.classList.add("edge-group");
    group.classList.toggle("selected", selectedEdgeId === edge.id);
    group.dataset.edgeId = edge.id;
    const path = createEdgePath(x1, y1, x2, y2);
    const hitPath = createEdgePath(x1, y1, x2, y2);
    hitPath.setAttribute("class", "connection-hit");
    const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
    title.textContent = edge.refSlot ? `输入槽位：${edge.refSlot}` : "节点连线";
    group.append(title, hitPath, path);
    group.addEventListener("click", (event) => {
      event.stopPropagation();
      clearNodeSelection();
      selectedEdgeId = edge.id;
      render();
    });
    const bend = Math.max(60, Math.abs(x2 - x1) * 0.45);
    const midX = (x1 + 3 * (x1 + bend) + 3 * (x2 - bend) + x2) / 8;
    const midY = (y1 + 3 * y1 + 3 * y2 + y2) / 8;
    const remove = document.createElementNS("http://www.w3.org/2000/svg", "g");
    remove.classList.add("edge-delete-control");
    remove.setAttribute("transform", `translate(${midX} ${midY})`);
    remove.setAttribute("aria-label", "删除连线");
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    circle.setAttribute("r", "11");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "text");
    icon.setAttribute("text-anchor", "middle");
    icon.setAttribute("dominant-baseline", "central");
    icon.textContent = "✂";
    remove.append(circle, icon);
    remove.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      deleteEdge(edge.id);
    });
    group.appendChild(remove);
    connectionsSvg.appendChild(group);
  }
  if (connectionDraft && pointer) {
    const path = createEdgePath(connectionDraft.x, connectionDraft.y, pointer.x, pointer.y);
    path.classList.add("connection-draft");
    connectionsSvg.appendChild(path);
  }
}

function createEdgePath(x1, y1, x2, y2) {
  const bend = Math.max(60, Math.abs(x2 - x1) * 0.45);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`);
  path.setAttribute("class", "connection");
  return path;
}

function renderInspector() {
  if (selectedNodeIds.size > 1) {
    inspector.classList.add("open");
    inspector.replaceChildren();
    const head = document.createElement("div");
    head.className = "inspector-head";
    const title = document.createElement("strong");
    title.textContent = `已选择 ${selectedNodeIds.size} 个节点`;
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-btn inspector-close";
    close.setAttribute("aria-label", "清除选择");
    close.textContent = "×";
    close.addEventListener("click", () => { clearNodeSelection(); render(); });
    head.append(title, close);
    const actions = document.createElement("div");
    actions.className = "inspector-form";
    actions.append(
      createMiniButton("对齐与分布", showArrangePanel),
      createMiniButton("复制所选", () => duplicateSelectedNodes()),
      createMiniButton("删除所选", deleteSelectedNodes, "danger"),
    );
    inspector.append(head, actions);
    return;
  }
  const edge = state.edges.find((item) => item.id === selectedEdgeId);
  if (edge) {
    const source = state.nodes.find((node) => node.id === edge.source);
    const target = state.nodes.find((node) => node.id === edge.target);
    inspector.classList.add("open");
    inspector.replaceChildren();
    const head = document.createElement("div");
    head.className = "inspector-head";
    const title = document.createElement("strong");
    title.textContent = "连线属性";
    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-btn inspector-close";
    close.setAttribute("aria-label", "关闭连线属性");
    close.textContent = "×";
    close.addEventListener("click", () => { selectedEdgeId = null; render(); });
    head.append(title, close);
    const form = document.createElement("div");
    form.className = "inspector-form edge-inspector";
    const route = document.createElement("div");
    route.className = "edge-route";
    route.innerHTML = '<div><span>来源</span><strong></strong></div><i>→</i><div><span>目标</span><strong></strong></div>';
    const routeNodes = route.querySelectorAll("strong");
    routeNodes[0].textContent = source?.title || "未知节点";
    routeNodes[1].textContent = target?.title || "未知节点";
    const kind = document.createElement("div");
    kind.className = "edge-kind";
    kind.textContent = `输入类型：${edge.inputKind === "image" ? "图片" : edge.inputKind === "video" ? "视频" : edge.inputKind === "audio" ? "音频" : "文本"}`;
    form.append(route, kind);
    if (target) {
      form.appendChild(createSelectField("输入槽位 / 顺序", edge.refSlot, edgeSlotOptions(edge, target), (value) => {
        const occupied = state.edges.find((item) => item.id !== edge.id && item.target === edge.target && item.refSlot === value);
        const before = snapshot();
        if (occupied) occupied.refSlot = edge.refSlot;
        edge.refSlot = value;
        commit(before);
      }));
    }
    form.appendChild(createMiniButton("删除连线", () => deleteEdge(edge.id), "danger"));
    inspector.append(head, form);
    return;
  }
  const node = state.nodes.find((item) => item.id === selectedNodeId);
  if (!node) {
    inspector.classList.remove("open");
    inspector.innerHTML = '<div class="inspector-empty"><strong>属性</strong><span>选择节点后可编辑内容</span></div>';
    return;
  }
  if (node.type === "ai-text") {
    inspector.classList.remove("open");
    inspector.innerHTML = '<div class="inspector-empty"><strong>文本生成</strong><span>提示词、模型和生成操作均在节点内完成</span></div>';
    return;
  }
  inspector.classList.add("open");
  inspector.replaceChildren();
  const head = document.createElement("div");
  head.className = "inspector-head";
  const title = document.createElement("strong");
  title.textContent = `${nodeTypeLabel(node.type)}属性`;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "icon-btn inspector-close";
  close.title = "关闭属性";
  close.setAttribute("aria-label", "关闭属性");
  close.textContent = "×";
  close.addEventListener("click", () => { clearNodeSelection(); render(); });
  head.append(title, close);

  const form = document.createElement("div");
  form.className = "inspector-form";
  form.appendChild(createTextField("名称", node.title, (value) => updateNodeLive(node.id, { title: value })));

  if (node.type === "text" || node.type === "prompt" || node.type === "storyboard-script" || node.type.startsWith("ai-")) {
    form.appendChild(createTextareaField(node.type === "prompt" ? "提示词" : "内容", node.content, (value) => updateNodeLive(node.id, { content: value })));
    if (node.type.startsWith("ai-")) {
      const providerOptions = AI_PROVIDER_OPTIONS[node.type] || [];
      form.appendChild(createSelectField("供应商", node.provider, providerOptions.length ? providerOptions : [["", "暂未接入可用供应商"]], (value) => {
        updateNode(node.id, { provider: value, model: defaultProviderModel(node.type, value) });
      }));
      form.appendChild(createTextField("模型", node.model, (value) => updateNodeLive(node.id, { model: value })));
      if (node.type === "ai-image") {
        form.appendChild(createSelectField("图片尺寸", node.imageSize || "1024x1024", [
          ["1024x1024", "1024 × 1024"], ["1536x1024", "1536 × 1024"], ["1024x1536", "1024 × 1536"], ["2048x2048", "2048 × 2048（模型需支持）"],
        ], (value) => updateNode(node.id, { imageSize: value })));
        form.appendChild(createSelectField("质量", node.imageQuality || "auto", [
          ["auto", "自动"], ["standard", "标准"], ["high", "高质量"],
        ], (value) => updateNode(node.id, { imageQuality: value })));
        form.appendChild(createTextField("批量数量", String(node.batchCount || 1), (value) => updateNodeLive(node.id, { batchCount: clamp(Number(value) || 1, 1, 8) })));
      }
      const status = document.createElement("div");
      status.className = `node-status ${node.status}`;
      status.textContent = node.status === "running" ? "生成中" : node.status === "success" ? "已完成" : node.status === "failed" ? `失败：${node.error}` : "等待运行";
      const run = document.createElement("button");
      run.type = "button";
      run.className = "run-btn";
      run.disabled = node.status === "running";
      run.textContent = node.status === "running" ? "生成中..." : "运行节点";
      run.addEventListener("click", () => runAiNode(node.id));
      form.append(status, run);
    }
  } else if (node.type === "collage") {
    form.appendChild(createTextField("列数", String(node.columns || 2), (value) => updateNodeLive(node.id, { columns: clamp(Number(value) || 2, 1, 6) })));
    form.appendChild(createTextField("间距", String(node.gap ?? 16), (value) => updateNodeLive(node.id, { gap: clamp(Number(value) || 0, 0, 96) })));
    form.appendChild(createTextField("背景色", node.background || "#ffffff", (value) => updateNodeLive(node.id, { background: value })));
    const status = document.createElement("div");
    status.className = `node-status ${node.status}`;
    status.textContent = node.status === "running" ? "合成中" : node.status === "success" ? "已完成" : node.status === "failed" ? `失败：${node.error}` : "连接图片节点后运行";
    const run = document.createElement("button");
    run.type = "button";
    run.className = "run-btn";
    run.disabled = node.status === "running";
    run.textContent = node.status === "running" ? "合成中..." : "生成拼图";
    run.addEventListener("click", () => runCollageNode(node.id));
    form.append(status, run);
  } else if (node.type === "slideshow") {
    form.appendChild(createTextField("每张时长（秒）", String(node.slideDuration || 2), (value) => updateNodeLive(node.id, { slideDuration: clamp(Number(value) || 2, 0.25, 30) })));
    const resolution = `${node.outputWidth || 1280}x${node.outputHeight || 720}`;
    form.appendChild(createSelectField("输出尺寸", resolution, [
      ["1280x720", "720p · 16:9"], ["1920x1080", "1080p · 16:9"], ["1080x1080", "1080 · 1:1"], ["1080x1920", "1080p · 9:16"], ["3840x2160", "4K · 16:9"],
    ], (value) => {
      const [width, height] = value.split("x").map(Number);
      updateNode(node.id, { outputWidth: width, outputHeight: height });
    }));
    const status = document.createElement("div");
    status.className = `node-status ${node.status}`;
    status.textContent = node.status === "running" ? "合成中" : node.status === "success" ? "已完成" : node.status === "failed" ? `失败：${node.error}` : "连接至少两张本地图片";
    const run = document.createElement("button");
    run.type = "button";
    run.className = "run-btn";
    run.disabled = node.status === "running";
    run.textContent = node.status === "running" ? "合成中..." : "生成 MP4";
    run.addEventListener("click", () => runSlideshowNode(node.id));
    form.append(status, run);
  } else {
    form.appendChild(createTextField("媒体 URL", node.mediaUrl, (value) => updateNodeLive(node.id, { mediaUrl: value })));
    const upload = document.createElement("label");
    upload.className = "upload-btn";
    upload.textContent = node.type === "image" ? "选择本地图片" : node.type === "audio" ? "选择本地音频" : "选择本地视频";
    const input = document.createElement("input");
    input.type = "file";
    input.accept = node.type === "image" ? "image/*" : node.type === "audio" ? "audio/*" : "video/*";
    input.hidden = true;
    input.addEventListener("change", () => loadMediaFile(node, input.files?.[0]));
    upload.appendChild(input);
    form.appendChild(upload);
    if (node.type === "image" && node.mediaUrl) {
      const actions = document.createElement("div");
      actions.className = "list-actions";
      actions.append(
        createMiniButton("2× 高清", () => runImageTool(node.id, "upscale", { scale: 2 })),
        createMiniButton("4× 高清", () => runImageTool(node.id, "upscale", { scale: 4 })),
        createMiniButton("移除背景", () => runImageTool(node.id, "remove-background")),
        createMiniButton("左转 90°", () => runImageTool(node.id, "edit", { rotate: 270 })),
        createMiniButton("右转 90°", () => runImageTool(node.id, "edit", { rotate: 90 })),
        createMiniButton("水平镜像", () => runImageTool(node.id, "edit", { flip: "horizontal" })),
        createMiniButton("裁剪与调色", () => showImageEditor(node)),
      );
      form.appendChild(actions);
    }
    if (node.type === "video" && node.mediaUrl) {
      const actions = document.createElement("div");
      actions.className = "list-actions";
      actions.append(
        createMiniButton("压缩 MP4", () => runVideoTool(node.id, "compress")),
        createMiniButton("提取音频", () => runVideoTool(node.id, "extract-audio")),
        createMiniButton("封面帧", () => runVideoTool(node.id, "thumbnail")),
      );
      form.appendChild(actions);
    }
  }
  inspector.append(head, form);
}

async function runSlideshowNode(nodeId) {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node || node.status === "running") return;
  const upstream = collectUpstreamNodes(nodeId);
  const images = upstream.filter((item) => ["image", "ai-image", "collage"].includes(item.type) && item.mediaUrl.startsWith("/assets/")).map((item) => item.mediaUrl);
  const audio = upstream.find((item) => item.type === "audio" && item.mediaUrl.startsWith("/assets/"))?.mediaUrl || "";
  if (images.length < 2) {
    showToast("请连接至少两张本地图片");
    return;
  }
  const task = { id: id("task"), nodeId, kind: "video", operation: "slideshow", title: `${node.title} · MP4`, status: "running", createdAt: new Date().toISOString() };
  const before = snapshot();
  node.status = "running";
  node.error = "";
  state.tasks.push(task);
  commit(before);
  try {
    const result = await runServerJob("video", {
      operation: "slideshow", images, audio, duration: node.slideDuration,
      width: node.outputWidth, height: node.outputHeight,
    }, task);
    applyTaskResult(task, result);
    task.status = "success";
    task.finishedAt = new Date().toISOString();
    showToast("图转视频完成");
  } catch (error) {
    node.status = error.name === "AbortError" ? "idle" : "failed";
    node.error = error.name === "AbortError" ? "" : error.message;
    task.status = error.name === "AbortError" ? "cancelled" : "failed";
    task.error = error.message;
    if (task.status === "failed") showToast(`图转视频失败：${error.message}`);
  } finally {
    taskControllers.delete(task.id);
  }
  commit();
}

async function runCollageNode(nodeId) {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node || node.status === "running") return;
  const images = collectUpstreamContent(nodeId).filter((value) => String(value).startsWith("/assets/") || String(value).startsWith("data:image/"));
  if (images.length < 2) {
    showToast("请先连接至少两个图片节点");
    return;
  }
  const task = { id: id("task"), nodeId, kind: "image", operation: "collage", title: `${node.title} · 拼图`, status: "running", createdAt: new Date().toISOString() };
  const before = snapshot();
  node.status = "running";
  node.error = "";
  state.tasks.push(task);
  commit(before);
  try {
    const result = await runServerJob("image", {
      operation: "collage", images, columns: node.columns, gap: node.gap, background: node.background,
    }, task);
    applyTaskResult(task, result);
    task.status = "success";
    task.finishedAt = new Date().toISOString();
    showToast(`拼图完成：${result.width} × ${result.height}`);
  } catch (error) {
    node.status = error.name === "AbortError" ? "idle" : "failed";
    node.error = error.name === "AbortError" ? "" : error.message;
    task.status = error.name === "AbortError" ? "cancelled" : "failed";
    task.error = error.message;
    if (task.status === "failed") showToast(`拼图失败：${error.message}`);
  } finally {
    taskControllers.delete(task.id);
  }
  commit();
}

async function runImageTool(nodeId, operation, options = {}) {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node?.mediaUrl) return;
  const task = { id: id("task"), nodeId, kind: "image", operation, title: `${node.title} · ${operation}`, status: "running", createdAt: new Date().toISOString() };
  const before = snapshot();
  node.status = "running";
  state.tasks.push(task);
  commit(before);
  try {
    const result = await runServerJob("image", { operation, image: node.mediaUrl, ...options }, task);
    applyTaskResult(task, result);
    task.status = "success";
    task.finishedAt = new Date().toISOString();
    showToast(`处理完成：${result.width} × ${result.height}`);
  } catch (error) {
    if (error.name === "AbortError" || task.status === "cancelled") {
      node.status = "idle";
      task.status = "cancelled";
    } else {
      node.status = "failed";
      node.error = error.message;
      task.status = "failed";
      task.error = error.message;
      showToast(`处理失败：${error.message}`);
    }
  } finally {
    taskControllers.delete(task.id);
  }
  commit();
}

function showImageEditor(node) {
  const panel = document.createElement("div");
  panel.className = "image-edit-panel";
  const aspect = createSelectField("中心裁剪比例", "original", [
    ["original", "保留原图"], ["1:1", "1:1 方形"], ["4:3", "4:3 横向"],
    ["3:4", "3:4 纵向"], ["16:9", "16:9 横向"], ["9:16", "9:16 纵向"],
  ], () => {});
  const aspectSelect = aspect.querySelector("select");
  const controls = {};
  const createRange = (key, label, min, max, step, value) => {
    const field = document.createElement("div");
    field.className = "field range-field";
    const heading = document.createElement("label");
    heading.append(document.createTextNode(label));
    const output = document.createElement("span");
    output.textContent = `${Math.round(value * 100)}%`;
    heading.appendChild(output);
    const input = document.createElement("input");
    input.type = "range"; input.min = min; input.max = max; input.step = step; input.value = value;
    input.addEventListener("input", () => { output.textContent = `${Math.round(Number(input.value) * 100)}%`; });
    controls[key] = input;
    field.append(heading, input);
    return field;
  };
  const actions = document.createElement("div");
  actions.className = "list-actions";
  actions.append(
    createMiniButton("应用编辑", () => {
      closeModal();
      runImageTool(node.id, "edit", {
        cropAspect: aspectSelect.value,
        brightness: Number(controls.brightness.value),
        contrast: Number(controls.contrast.value),
        saturation: Number(controls.saturation.value),
      });
    }),
    createMiniButton("取消", closeModal),
  );
  panel.append(
    aspect,
    createRange("brightness", "亮度", .2, 2, .05, 1),
    createRange("contrast", "对比度", .2, 2, .05, 1),
    createRange("saturation", "饱和度", 0, 2, .05, 1),
    actions,
  );
  openModal(`编辑「${node.title}」`, panel);
}

async function runVideoTool(nodeId, operation, options = {}) {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node?.mediaUrl) return;
  const task = { id: id("task"), nodeId, kind: "video", operation, title: `${node.title} · ${operation}`, status: "running", createdAt: new Date().toISOString() };
  const before = snapshot();
  node.status = "running";
  state.tasks.push(task);
  commit(before);
  try {
    const result = await runServerJob("video", { operation, video: node.mediaUrl, ...options }, task);
    applyTaskResult(task, result);
    task.status = "success";
    task.finishedAt = new Date().toISOString();
    showToast("视频处理完成");
  } catch (error) {
    if (error.name === "AbortError" || task.status === "cancelled") {
      node.status = "idle";
      task.status = "cancelled";
    } else {
      node.status = "failed";
      node.error = error.message;
      task.status = "failed";
      task.error = error.message;
      showToast(`视频处理失败：${error.message}`);
    }
  } finally {
    taskControllers.delete(task.id);
  }
  commit();
}

function createSelectField(labelText, value, options, onChange) {
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = labelText;
  const select = document.createElement("select");
  select.className = "field-select";
  for (const [optionValue, optionLabel] of options) {
    const option = document.createElement("option");
    option.value = optionValue;
    option.textContent = optionLabel;
    option.selected = optionValue === value;
    select.appendChild(option);
  }
  select.addEventListener("change", () => onChange(select.value));
  field.append(label, select);
  return field;
}

function collectUpstreamContent(nodeId) {
  return collectUpstreamNodes(nodeId)
    .map((node) => node.type === "ai-text" ? node.outputText || node.content : node.content || node.mediaUrl)
    .filter(Boolean);
}

function collectUpstreamNodes(nodeId) {
  const sourceIds = state.edges.filter((edge) => edge.target === nodeId)
    .sort((a, b) => String(a.refSlot).localeCompare(String(b.refSlot)) || String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((edge) => edge.source);
  return sourceIds.map((sourceId) => state.nodes.find((node) => node.id === sourceId)).filter(Boolean);
}

async function runAiNode(nodeId, promptOverride = "") {
  const node = state.nodes.find((item) => item.id === nodeId);
  if (!node || node.status === "running") return false;
  const prompt = promptOverride || (node.type === "ai-text" ? node.prompt : node.content);
  if (!String(prompt || "").trim()) {
    showToast("请先输入提示词");
    return false;
  }
  if (!providerSupportsNode(node.type, node.provider)) {
    const message = node.provider === "agnes"
      ? "Agnes AI 当前仅支持文本生成，请使用 AI 文本节点"
      : `${nodeTypeLabel(node.type)}尚未接入该供应商`;
    node.status = "failed";
    node.error = message;
    showToast(message);
    commit();
    return false;
  }
  if (node.provider === "agnes" && node.model !== "agnes-2.0-flash") {
    node.model = "agnes-2.0-flash";
  }
  const task = { id: id("task"), nodeId, kind: "generate", operation: node.type, title: `${node.title} · ${node.model}`, status: "running", createdAt: new Date().toISOString() };
  const before = snapshot();
  node.status = "running";
  node.error = "";
  state.tasks.push(task);
  commit(before);
  try {
    const result = await runServerJob("generate", {
      kind: node.type.slice(3), provider: node.provider, model: node.model,
      prompt, inputs: collectUpstreamContent(node.id),
      size: node.imageSize, quality: node.imageQuality, count: node.batchCount,
    }, task);
    applyTaskResult(task, result);
    task.status = "success";
    task.finishedAt = new Date().toISOString();
    showToast(`${node.title} 已完成`);
    return true;
  } catch (error) {
    if (error.name === "AbortError" || task.status === "cancelled") {
      node.status = "idle";
      task.status = "cancelled";
    } else {
      node.status = "failed";
      node.error = error.message;
      task.status = "failed";
      task.error = error.message;
      showToast(`生成失败：${error.message}`);
    }
    return false;
  } finally {
    taskControllers.delete(task.id);
    commit();
  }
}

async function runAllAiNodes() {
  const button = document.getElementById("runAllBtn");
  const aiNodes = state.nodes.filter((node) => node.type.startsWith("ai-"));
  if (!aiNodes.length) {
    showToast("当前画布没有 AI 节点");
    return;
  }
  const ids = new Set(aiNodes.map((node) => node.id));
  const remaining = new Set(ids);
  const completed = new Set();
  const levels = [];
  while (remaining.size) {
    const ready = [...remaining].filter((nodeId) => state.edges
      .filter((edge) => edge.target === nodeId && ids.has(edge.source))
      .every((edge) => completed.has(edge.source)));
    if (!ready.length) {
      showToast("工作流存在循环依赖，请先调整连线");
      return;
    }
    levels.push(ready);
    for (const nodeId of ready) {
      remaining.delete(nodeId);
      completed.add(nodeId);
    }
  }
  button.disabled = true;
  button.textContent = "运行中...";
  showToast(`开始运行 ${aiNodes.length} 个 AI 节点`);
  try {
    const results = [];
    const failedNodes = new Set();
    let skipped = 0;
    for (const level of levels) {
      const runnable = level.filter((nodeId) => {
        const blocked = state.edges.some((edge) => edge.target === nodeId && failedNodes.has(edge.source));
        if (blocked) {
          failedNodes.add(nodeId);
          skipped += 1;
        }
        return !blocked;
      });
      const levelResults = await Promise.all(runnable.map((nodeId) => runAiNode(nodeId)));
      levelResults.forEach((ok, index) => { if (!ok) failedNodes.add(runnable[index]); });
      results.push(...levelResults);
    }
    const succeeded = results.filter(Boolean).length;
    const failed = results.length - succeeded;
    showToast(failed || skipped
      ? `工作流结束：成功 ${succeeded}，失败 ${failed}，跳过 ${skipped}`
      : `工作流完成：${succeeded} 个节点成功`);
  } finally {
    button.disabled = false;
    button.textContent = "运行全部";
  }
}

function createTextField(labelText, value, onChange) {
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = labelText;
  const input = document.createElement("input");
  input.value = value;
  let before = null;
  input.addEventListener("focus", () => { before = snapshot(); });
  input.addEventListener("input", () => onChange(input.value));
  input.addEventListener("blur", () => { finishLiveEdit(before); before = null; });
  field.append(label, input);
  return field;
}

function createTextareaField(labelText, value, onChange) {
  const field = document.createElement("div");
  field.className = "field";
  const label = document.createElement("label");
  label.textContent = labelText;
  const textarea = document.createElement("textarea");
  textarea.value = value;
  let before = null;
  textarea.addEventListener("focus", () => { before = snapshot(); });
  textarea.addEventListener("input", () => onChange(textarea.value));
  textarea.addEventListener("blur", () => { finishLiveEdit(before); before = null; });
  field.append(label, textarea);
  return field;
}

async function loadMediaFile(node, file) {
  if (!file) return;
  const maxSize = node.type === "image" ? 12 * 1024 * 1024 : 60 * 1024 * 1024;
  if (file.size > maxSize) {
    showToast(`文件过大，当前限制 ${Math.round(maxSize / 1024 / 1024)} MB`);
    return;
  }
  try {
    const form = new FormData();
    form.append("file", file, file.name);
    const response = await fetch("/api/assets", { method: "POST", body: form });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
    updateNode(node.id, { mediaUrl: result.url, fileName: result.name });
    showToast("素材已保存到项目资产库");
  } catch (error) {
    showToast(`上传失败：${error.message}`);
  }
}

function setZoom(nextZoom, anchorX = viewport.clientWidth / 2, anchorY = viewport.clientHeight / 2) {
  const beforeZoom = state.view.zoom;
  const zoom = clamp(nextZoom, 0.3, 2);
  const worldX = (anchorX - state.view.x) / beforeZoom;
  const worldY = (anchorY - state.view.y) / beforeZoom;
  state.view.x = anchorX - worldX * zoom;
  state.view.y = anchorY - worldY * zoom;
  state.view.zoom = zoom;
  scheduleSave();
  render();
}

function fitView() {
  if (!state.nodes.length) {
    state.view = { x: 80, y: 60, zoom: 1 };
    render();
    return;
  }
  const minX = Math.min(...state.nodes.map((node) => node.x));
  const minY = Math.min(...state.nodes.map((node) => node.y));
  const maxX = Math.max(...state.nodes.map((node) => node.x + nodeWidth(node)));
  const maxY = Math.max(...state.nodes.map((node) => node.y + nodeHeight(node)));
  const padding = 100;
  const zoom = clamp(Math.min((viewport.clientWidth - padding) / (maxX - minX), (viewport.clientHeight - padding) / (maxY - minY)), 0.3, 1.2);
  state.view.zoom = zoom;
  state.view.x = (viewport.clientWidth - (maxX - minX) * zoom) / 2 - minX * zoom;
  state.view.y = (viewport.clientHeight - (maxY - minY) * zoom) / 2 - minY * zoom;
  scheduleSave();
  render();
}

function undo() {
  if (!history.length) return;
  future.push(snapshot());
  state = normalizeState(JSON.parse(history.pop()));
  clearNodeSelection();
  render();
  scheduleSave();
}

function redo() {
  if (!future.length) return;
  history.push(snapshot());
  state = normalizeState(JSON.parse(future.pop()));
  clearNodeSelection();
  render();
  scheduleSave();
}

function exportProject() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.name.replace(/[\\/:*?"<>|]/g, "-") || "open-canvas"}.json`;
  link.click();
  URL.revokeObjectURL(url);
  showToast("项目已导出");
}

function roundedRectPath(context, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
  context.closePath();
}

function drawWrappedText(context, value, x, y, maxWidth, maxLines = 7) {
  const words = String(value || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (context.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length >= maxLines) break;
    } else line = candidate;
  }
  if (line && lines.length < maxLines) lines.push(line);
  lines.forEach((item, index) => context.fillText(item, x, y + index * 20));
}

async function loadExportImage(url) {
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    return await createImageBitmap(await response.blob());
  } catch {
    return null;
  }
}

async function exportCanvasPng(requestedScale) {
  if (!state.nodes.length) return showToast("当前画布没有可导出的节点");
  const padding = 60;
  const nodeHeight = 220;
  const minX = Math.min(...state.nodes.map((node) => node.x)) - padding;
  const minY = Math.min(...state.nodes.map((node) => node.y)) - padding;
  const maxX = Math.max(...state.nodes.map((node) => node.x + NODE_WIDTH)) + padding;
  const maxY = Math.max(...state.nodes.map((node) => node.y + nodeHeight)) + padding;
  const logicalWidth = Math.max(1, Math.ceil(maxX - minX));
  const logicalHeight = Math.max(1, Math.ceil(maxY - minY));
  const maxScaleByPixels = Math.sqrt(80_000_000 / (logicalWidth * logicalHeight));
  const maxScaleBySide = Math.min(16384 / logicalWidth, 16384 / logicalHeight);
  const scale = Math.max(0.25, Math.min(requestedScale, maxScaleByPixels, maxScaleBySide));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(logicalWidth * scale));
  canvas.height = Math.max(1, Math.floor(logicalHeight * scale));
  const context = canvas.getContext("2d");
  context.scale(scale, scale);
  context.fillStyle = "#0b0d10";
  context.fillRect(0, 0, logicalWidth, logicalHeight);
  context.translate(-minX, -minY);
  context.strokeStyle = "#667386";
  context.lineWidth = 2.5;
  for (const edge of state.edges) {
    const source = state.nodes.find((node) => node.id === edge.source);
    const target = state.nodes.find((node) => node.id === edge.target);
    if (!source || !target) continue;
    const sx = source.x + nodeWidth(source);
    const sy = source.y + 75;
    const tx = target.x;
    const ty = target.y + 75;
    const bend = Math.max(70, Math.abs(tx - sx) * 0.45);
    context.beginPath();
    context.moveTo(sx, sy);
    context.bezierCurveTo(sx + bend, sy, tx - bend, ty, tx, ty);
    context.stroke();
  }
  const media = await Promise.all(state.nodes.map((node) => (node.type === "image" || node.type === "ai-image" || node.type === "collage") ? loadExportImage(node.mediaUrl) : null));
  state.nodes.forEach((node, index) => {
    roundedRectPath(context, node.x, node.y, NODE_WIDTH, nodeHeight, 8);
    context.fillStyle = "#15191f";
    context.fill();
    context.strokeStyle = "#414a56";
    context.lineWidth = 1;
    context.stroke();
    context.fillStyle = "#191d23";
    context.fillRect(node.x + 1, node.y + 1, NODE_WIDTH - 2, 39);
    context.fillStyle = "#f4f6f8";
    context.font = "600 13px system-ui, sans-serif";
    context.fillText(node.title || nodeTypeLabel(node.type), node.x + 14, node.y + 25, NODE_WIDTH - 28);
    const image = media[index];
    if (image) {
      const targetX = node.x + 12;
      const targetY = node.y + 52;
      const targetWidth = NODE_WIDTH - 24;
      const targetHeight = nodeHeight - 64;
      const ratio = Math.min(targetWidth / image.width, targetHeight / image.height);
      const width = image.width * ratio;
      const height = image.height * ratio;
      context.drawImage(image, targetX + (targetWidth - width) / 2, targetY + (targetHeight - height) / 2, width, height);
      image.close?.();
    } else {
      context.fillStyle = "#c7cdd5";
      context.font = "12px system-ui, sans-serif";
      drawWrappedText(context, node.content || node.fileName || nodeTypeLabel(node.type), node.x + 14, node.y + 66, NODE_WIDTH - 28);
    }
  });
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) return showToast("画布导出失败");
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${state.name.replace(/[\\/:*?"<>|]/g, "-") || "open-canvas"}-${canvas.width}x${canvas.height}.png`;
  link.click();
  URL.revokeObjectURL(url);
  showToast(`已导出 ${canvas.width} × ${canvas.height} PNG${scale < requestedScale ? "（已按浏览器上限缩放）" : ""}`);
}

function showExportPanel() {
  const panel = document.createElement("div");
  panel.className = "export-grid";
  panel.append(
    createMiniButton("项目 JSON", () => { exportProject(); closeDockPanel(); }),
    createMiniButton("PNG 1×", () => { closeDockPanel(); exportCanvasPng(1); }),
    createMiniButton("PNG 2×", () => { closeDockPanel(); exportCanvasPng(2); }),
    createMiniButton("PNG 4×", () => { closeDockPanel(); exportCanvasPng(4); }),
  );
  openDockPanel("文件与导出", panel, document.getElementById("filesBtn"));
}

async function importProject(file) {
  if (!file) return;
  try {
    const imported = normalizeState(JSON.parse(await file.text()));
    if (!imported) throw new Error("格式无效");
    history.push(snapshot());
    state = imported;
    future = [];
    clearNodeSelection();
    commit();
    showToast("项目已导入");
  } catch (error) {
    showToast(`导入失败：${error.message}`);
  }
}

viewport.addEventListener("pointerdown", (event) => {
  if (beginCanvasPan(event)) return;
  if (event.target !== viewport && event.target !== world && event.target !== nodesLayer && event.target !== connectionsSvg) return;
  if (event.button !== 0) return;
  const rect = viewport.getBoundingClientRect();
  selectionState = {
    startX: event.clientX - rect.left,
    startY: event.clientY - rect.top,
    currentX: event.clientX - rect.left,
    currentY: event.clientY - rect.top,
    activated: false,
  };
  selectionBox.hidden = true;
  selectionBox.style.left = `${selectionState.startX}px`;
  selectionBox.style.top = `${selectionState.startY}px`;
  selectionBox.style.width = "0px";
  selectionBox.style.height = "0px";
  viewport.setPointerCapture(event.pointerId);
});

viewport.addEventListener("pointermove", (event) => {
  if (resizeState) {
    const node = state.nodes.find((item) => item.id === resizeState.nodeId);
    if (!node) return;
    node.width = clamp(resizeState.width + (event.clientX - resizeState.startX) / state.view.zoom, 260, 1200);
    node.height = clamp(resizeState.height + (event.clientY - resizeState.startY) / state.view.zoom, 286, 1200);
    resizeState.element.style.setProperty("--node-width", `${node.width}px`);
    resizeState.element.style.setProperty("--node-height", `${node.height}px`);
    renderEdges();
    renderMinimap();
  } else if (selectionState) {
    const rect = viewport.getBoundingClientRect();
    selectionState.currentX = clamp(event.clientX - rect.left, 0, rect.width);
    selectionState.currentY = clamp(event.clientY - rect.top, 0, rect.height);
    if (!selectionState.activated && Math.hypot(
      selectionState.currentX - selectionState.startX,
      selectionState.currentY - selectionState.startY,
    ) > 3) {
      selectionState.activated = true;
      selectionBox.hidden = false;
    }
    if (!selectionState.activated) return;
    const left = Math.min(selectionState.startX, selectionState.currentX);
    const top = Math.min(selectionState.startY, selectionState.currentY);
    selectionBox.style.left = `${left}px`;
    selectionBox.style.top = `${top}px`;
    selectionBox.style.width = `${Math.abs(selectionState.currentX - selectionState.startX)}px`;
    selectionBox.style.height = `${Math.abs(selectionState.currentY - selectionState.startY)}px`;
  } else if (dragState) {
    const dx = (event.clientX - dragState.startX) / state.view.zoom;
    const dy = (event.clientY - dragState.startY) / state.view.zoom;
    for (const position of dragState.positions) {
      const node = state.nodes.find((item) => item.id === position.id);
      if (!node) continue;
      node.x = clamp(position.x + dx, 0, WORLD_WIDTH - nodeWidth(node));
      node.y = clamp(position.y + dy, 0, WORLD_HEIGHT - nodeHeight(node));
    }
    renderNodes();
    renderEdges();
  } else if (panState) {
    state.view.x = panState.viewX + event.clientX - panState.x;
    state.view.y = panState.viewY + event.clientY - panState.y;
    world.style.transform = `translate(${state.view.x}px, ${state.view.y}px) scale(${state.view.zoom})`;
    viewport.style.setProperty("--grid-x", `${state.view.x % (24 * state.view.zoom)}px`);
    viewport.style.setProperty("--grid-y", `${state.view.y % (24 * state.view.zoom)}px`);
    renderMinimap();
  } else if (connectionDraft) {
    renderEdges(screenToWorld(event.clientX, event.clientY));
  }
});

viewport.addEventListener("pointerup", (event) => {
  if (resizeState) {
    resizeState.element.classList.remove("is-resizing");
    const before = resizeState.before;
    resizeState = null;
    commit(before);
    return;
  }
  if (selectionState) {
    if (selectionState.activated) {
      const viewportRect = viewport.getBoundingClientRect();
      const left = viewportRect.left + Math.min(selectionState.startX, selectionState.currentX);
      const right = viewportRect.left + Math.max(selectionState.startX, selectionState.currentX);
      const top = viewportRect.top + Math.min(selectionState.startY, selectionState.currentY);
      const bottom = viewportRect.top + Math.max(selectionState.startY, selectionState.currentY);
      selectedNodeIds = new Set([...nodesLayer.querySelectorAll(".canvas-node")].filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.right >= left && rect.left <= right && rect.bottom >= top && rect.top <= bottom;
      }).map((element) => element.dataset.nodeId));
    } else {
      clearNodeSelection();
    }
    selectedNodeId = [...selectedNodeIds].at(-1) || null;
    selectedEdgeId = null;
    selectionState = null;
    selectionBox.hidden = true;
    render();
  }
  if (dragState) commit(dragState.before);
  if (panState) scheduleSave();
  const pendingConnection = connectionDraft;
  if (pendingConnection) {
    const targetElement = document.elementFromPoint(event.clientX, event.clientY)?.closest(".canvas-node");
    if (targetElement) connectNodes(pendingConnection.source, targetElement.dataset.nodeId);
    else showReferenceCreateMenu(pendingConnection.source, event.clientX, event.clientY);
  }
  dragState = null;
  panState = null;
  if (!connectionDraft?.menuOpen) connectionDraft = null;
  viewport.classList.remove("is-panning");
  if (pendingConnection && !connectionDraft?.menuOpen) renderNodes();
  if (!connectionDraft?.menuOpen) renderEdges();
});

viewport.addEventListener("pointercancel", () => {
  selectionState = null;
  dragState = null;
  panState = null;
  connectionDraft = null;
  selectionBox.hidden = true;
  viewport.classList.remove("is-panning");
  render();
});

viewport.addEventListener("wheel", (event) => {
  event.preventDefault();
  const rect = viewport.getBoundingClientRect();
  const factor = event.deltaY > 0 ? 0.9 : 1.1;
  setZoom(state.view.zoom * factor, event.clientX - rect.left, event.clientY - rect.top);
}, { passive: false });

viewport.addEventListener("dblclick", (event) => {
  if (event.target === viewport || event.target === world || event.target === nodesLayer || event.target === connectionsSvg) {
    addNode("prompt", { x: event.clientX, y: event.clientY });
  }
});

let contextMenu = null;

function closeContextMenu() {
  document.querySelectorAll(".canvas-context-menu, .reference-create-menu").forEach((menu) => menu.remove());
  contextMenu = null;
  if (connectionDraft?.menuOpen) {
    connectionDraft = null;
    renderNodes();
    renderEdges();
  }
}

function referenceMenuIcon(kind) {
  const paths = {
    text: '<path d="M5 5h14M9 19h6M12 5v14"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>',
    video: '<rect x="2" y="5" width="14" height="14" rx="2"/><path d="m16 10 6-3v10l-6-3z"/>',
    audio: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
    storyboard: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M3 14h18M8 4v16"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[kind]}</svg>`;
}

function showReferenceCreateMenu(sourceNodeId, clientX, clientY) {
  closeContextMenu();
  const source = state.nodes.find((node) => node.id === sourceNodeId);
  if (!source) return;
  const sourceKind = nodeOutputKind(source);
  const definitions = [
    { type: "ai-text", label: "文本", icon: "text" },
    { type: "ai-image", label: "图像", icon: "image" },
    { type: "ai-video", label: "视频", icon: "video" },
    { type: "ai-audio", label: "音频", icon: "audio" },
    { type: "storyboard-script", label: "分镜脚本", icon: "storyboard", badge: "BETA" },
  ].filter((item) => targetAllowedKinds({ type: item.type }).includes(sourceKind));
  if (!definitions.length) {
    connectionDraft = null;
    renderNodes();
    renderEdges();
    return showToast("该节点没有可用的引用生成类型");
  }
  const point = screenToWorld(clientX, clientY);
  connectionDraft = {
    source: sourceNodeId,
    x: source.x + nodeWidth(source),
    y: source.y + 75,
    pointer: point,
    menuOpen: true,
  };
  renderNodes();
  renderEdges(point);
  const menu = document.createElement("section");
  menu.className = "reference-create-menu";
  menu.setAttribute("role", "menu");
  const title = document.createElement("strong");
  title.className = "reference-create-title";
  title.textContent = "引用该节点生成";
  menu.appendChild(title);
  for (const definition of definitions) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "reference-create-row";
    row.setAttribute("role", "menuitem");
    row.innerHTML = `<span class="reference-create-icon">${referenceMenuIcon(definition.icon)}</span><span>${definition.label}</span>${definition.badge ? `<b>${definition.badge}</b>` : ""}`;
    row.addEventListener("click", () => {
      const activeSourceId = connectionDraft?.source;
      connectionDraft = null;
      menu.remove();
      const node = addNode(definition.type, { x: clientX, y: clientY });
      if (node && activeSourceId) connectNodes(activeSourceId, node.id);
    });
    menu.appendChild(row);
  }
  document.body.appendChild(menu);
  const menuWidth = menu.offsetWidth;
  const menuHeight = menu.offsetHeight;
  menu.style.left = `${clamp(clientX + 18, 12, window.innerWidth - menuWidth - 12)}px`;
  menu.style.top = `${clamp(clientY - 26, 12, window.innerHeight - menuHeight - 12)}px`;
  contextMenu = menu;
}

function positionContextMenu(menu, clientX, clientY, anchorRect = null) {
  document.body.appendChild(menu);
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = anchorRect
    ? (anchorRect.right + width + 8 <= window.innerWidth ? anchorRect.right + 4 : anchorRect.left - width - 4)
    : (clientX + width + 8 <= window.innerWidth ? clientX : clientX - width);
  const top = anchorRect
    ? Math.min(anchorRect.top, window.innerHeight - height - 8)
    : (clientY + height + 8 <= window.innerHeight ? clientY : clientY - height);
  menu.style.left = `${Math.max(8, left)}px`;
  menu.style.top = `${Math.max(8, top)}px`;
}

function createContextMenu(items, clientX, clientY, anchorRect = null, isSubmenu = false) {
  const menu = document.createElement("div");
  menu.className = `canvas-context-menu${isSubmenu ? " submenu" : ""}`;
  menu.setAttribute("role", "menu");
  for (const item of items) {
    if (item === "separator") {
      const separator = document.createElement("div");
      separator.className = "context-menu-separator";
      menu.appendChild(separator);
      continue;
    }
    const row = document.createElement("button");
    row.type = "button";
    row.className = `context-menu-row${item.danger ? " danger" : ""}`;
    row.disabled = Boolean(item.disabled);
    row.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.className = "context-menu-label";
    label.textContent = item.label;
    row.appendChild(label);
    if (item.shortcut) {
      const shortcut = document.createElement("kbd");
      shortcut.textContent = item.shortcut;
      row.appendChild(shortcut);
    }
    if (item.children?.length) {
      const arrow = document.createElement("span");
      arrow.className = "context-menu-arrow";
      arrow.textContent = "▶";
      row.appendChild(arrow);
      let submenu = null;
      const openSubmenu = () => {
        submenu?.remove();
        submenu = createContextMenu(item.children, 0, 0, row.getBoundingClientRect(), true);
        menu._submenu = submenu;
      };
      row.addEventListener("mouseenter", openSubmenu);
      row.addEventListener("click", (event) => {
        event.stopPropagation();
        openSubmenu();
      });
    } else {
      row.addEventListener("mouseenter", () => {
        menu._submenu?.remove();
        menu._submenu = null;
      });
      row.addEventListener("click", () => {
        closeContextMenu();
        item.action?.();
      });
    }
    menu.appendChild(row);
  }
  positionContextMenu(menu, clientX, clientY, anchorRect);
  return menu;
}

function showContextMenu(items, clientX, clientY) {
  closeContextMenu();
  contextMenu = createContextMenu(items, clientX, clientY);
}

function nodeCreationMenu(clientPoint, sourceNodeId = "") {
  const definitions = [
    ["ai-text", "生成文本"], ["ai-image", "生成图像"], ["ai-video", "生成视频"], ["ai-audio", "生成音频"],
    ["separator", ""], ["image", "图片素材"], ["video", "视频素材"],
    ["audio", "音频素材"], ["text", "注释"],
  ];
  const source = state.nodes.find((node) => node.id === sourceNodeId);
  const sourceKind = nodeOutputKind(source);
  return definitions.flatMap(([type, label]) => {
    if (type === "separator") return sourceNodeId ? [] : ["separator"];
    if (sourceNodeId && !targetAllowedKinds({ type }).includes(sourceKind)) return [];
    return [{ label, action: () => {
      const node = addNode(type, clientPoint);
      if (sourceNodeId && node) connectNodes(sourceNodeId, node.id);
    } }];
  });
}

viewport.addEventListener("contextmenu", (event) => {
  event.preventDefault();
  event.stopPropagation();
  const nodeElement = event.target.closest(".canvas-node");
  if (nodeElement) {
    const nodeId = nodeElement.dataset.nodeId;
    if (!selectedNodeIds.has(nodeId)) selectOnlyNode(nodeId);
    render();
    const count = selectedNodeIds.size;
    showContextMenu([
      { label: count > 1 ? `复制 ${count} 个节点` : "复制节点", shortcut: "⌘C", action: copySelectedNodes },
      { label: "剪切节点", shortcut: "⌘X", action: cutSelectedNodes },
      { label: "创建副本", shortcut: "⌘D", action: () => duplicateSelectedNodes() },
      "separator",
      { label: "排列节点", disabled: count < 2, action: showArrangePanel },
      { label: "创建工作流", disabled: count < 2, action: showWorkflows },
      { label: "创建节点并连线", children: nodeCreationMenu({ x: event.clientX + 300, y: event.clientY }, nodeId) },
      "separator",
      { label: count > 1 ? `删除 ${count} 个节点` : "删除节点", shortcut: "⌫", danger: true, action: deleteSelectedNodes },
    ], event.clientX, event.clientY);
    return;
  }
  clearNodeSelection();
  selectedEdgeId = null;
  render();
  const point = { x: event.clientX, y: event.clientY };
  showContextMenu([
    { label: "添加节点", children: nodeCreationMenu(point) },
    { label: "粘贴", shortcut: "⌘V", disabled: !copiedNodes.length, action: () => pasteCopiedNodes(point) },
    "separator",
    { label: "全选", shortcut: "⌘A", disabled: !state.nodes.length, action: () => {
      selectedNodeIds = new Set(state.nodes.map((node) => node.id));
      selectedNodeId = state.nodes.at(-1)?.id || null;
      render();
    } },
    { label: "自适应", action: fitView },
    "separator",
    { label: "撤销", shortcut: "⌘Z", disabled: !history.length, action: undo },
    { label: "重做", shortcut: "⇧⌘Z", disabled: !future.length, action: redo },
  ], event.clientX, event.clientY);
});

document.addEventListener("pointerdown", (event) => {
  if (contextMenu && !event.target.closest(".canvas-context-menu, .reference-create-menu")) closeContextMenu();
  if (openTextModelMenuNodeId && !event.target.closest(".ai-text-model-wrap")) {
    openTextModelMenuNodeId = null;
    renderNodes();
  }
  if (openSlashMenuNodeId && !event.target.closest(".text-slash-menu, .ai-text-prompt")) {
    openSlashMenuNodeId = null;
    slashSubmenuOpen = false;
    renderNodes();
  }
}, true);
window.addEventListener("blur", closeContextMenu);
window.addEventListener("resize", closeContextMenu);
viewport.addEventListener("scroll", closeContextMenu);

projectNameInput.addEventListener("change", () => {
  const before = snapshot();
  state.name = projectNameInput.value.trim() || "未命名项目";
  commit(before);
});

document.querySelectorAll("[data-add-node]").forEach((button) => {
  button.addEventListener("click", () => {
    addNode(button.dataset.addNode);
    document.getElementById("nodePalette").hidden = true;
  });
});
document.querySelectorAll("[data-empty-node]").forEach((button) => {
  button.addEventListener("click", () => addNode(button.dataset.emptyNode));
});
const nodePalette = document.getElementById("nodePalette");
const nodePaletteButton = document.getElementById("nodePaletteBtn");
const moreActionsMenu = document.getElementById("moreActionsMenu");
const moreActionsButton = document.getElementById("moreActionsBtn");
nodePaletteButton.addEventListener("click", (event) => {
  event.stopPropagation();
  nodePalette.hidden = !nodePalette.hidden;
});
document.getElementById("quickGenerateBtn").addEventListener("click", () => {
  nodePalette.hidden = false;
});
moreActionsButton.addEventListener("click", (event) => {
  event.stopPropagation();
  moreActionsMenu.hidden = !moreActionsMenu.hidden;
});
moreActionsMenu.addEventListener("click", (event) => {
  const command = event.target.closest("[data-command]")?.dataset.command;
  if (!command) return;
  moreActionsMenu.hidden = true;
  if (command === "undo") undo();
  if (command === "redo") redo();
  if (command === "run-all") runAllAiNodes();
  if (command === "arrange") showArrangePanel();
  if (command === "export") showExportPanel();
  if (command === "import") document.getElementById("importInput").click();
});
document.addEventListener("pointerdown", (event) => {
  if (!nodePalette.hidden && !nodePalette.contains(event.target) && event.target !== nodePaletteButton) nodePalette.hidden = true;
  if (!moreActionsMenu.hidden && !moreActionsMenu.contains(event.target) && event.target !== moreActionsButton) moreActionsMenu.hidden = true;
});
document.getElementById("minimapToggleBtn").addEventListener("click", () => minimap.classList.toggle("visible"));
document.getElementById("dotsToggleBtn").addEventListener("click", () => viewport.classList.toggle("hide-grid"));
document.getElementById("zoomSlider").addEventListener("input", (event) => setZoom(Number(event.target.value) / 100));
document.getElementById("zoomInBtn").addEventListener("click", () => setZoom(state.view.zoom * 1.15));
document.getElementById("addPageBtn").addEventListener("click", addPage);
document.getElementById("zoomOutBtn").addEventListener("click", () => setZoom(state.view.zoom / 1.15));
document.getElementById("fitBtn").addEventListener("click", fitView);
document.getElementById("undoBtn").addEventListener("click", undo);
document.getElementById("redoBtn").addEventListener("click", redo);
document.getElementById("projectsBtn").addEventListener("click", showProjects);
document.getElementById("assetsBtn").addEventListener("click", showAssets);
document.getElementById("workflowsBtn").addEventListener("click", showWorkflows);
document.getElementById("filesBtn").addEventListener("click", showExportPanel);
document.getElementById("runAllBtn").addEventListener("click", runAllAiNodes);
document.getElementById("arrangeBtn").addEventListener("click", showArrangePanel);
document.getElementById("tasksBtn").addEventListener("click", showTasks);
document.getElementById("settingsBtn").addEventListener("click", showSettings);
document.getElementById("dockPanelClose").addEventListener("click", closeDockPanel);
document.getElementById("modalClose").addEventListener("click", closeModal);
modalOverlay.addEventListener("pointerdown", (event) => { if (event.target === modalOverlay) closeModal(); });
document.getElementById("exportBtn").addEventListener("click", showExportPanel);
document.getElementById("importBtn").addEventListener("click", () => document.getElementById("importInput").click());
document.getElementById("importInput").addEventListener("change", (event) => importProject(event.target.files?.[0]));
document.getElementById("clearBtn").addEventListener("click", () => {
  if (!state.nodes.length || !window.confirm("确定清空当前画布？此操作可以撤销。")) return;
  const before = snapshot();
  state.nodes = [];
  state.edges = [];
  clearNodeSelection();
  commit(before);
});

minimap.addEventListener("pointerdown", (event) => {
  event.stopPropagation();
  const rect = minimap.getBoundingClientRect();
  const worldX = ((event.clientX - rect.left) / rect.width) * WORLD_WIDTH;
  const worldY = ((event.clientY - rect.top) / rect.height) * WORLD_HEIGHT;
  state.view.x = viewport.clientWidth / 2 - worldX * state.view.zoom;
  state.view.y = viewport.clientHeight / 2 - worldY * state.view.zoom;
  scheduleSave();
  render();
});

document.addEventListener("keydown", (event) => {
  const editing = isEditingText();
  if (!editing && event.code === "Space") {
    event.preventDefault();
    spaceHeld = true;
    viewport.classList.add("pan-ready");
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    event.shiftKey ? redo() : undo();
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    saveCurrentProject().then(() => {
      saveState.textContent = "已保存";
      showToast("项目已保存");
    });
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "y") {
    event.preventDefault();
    redo();
  } else if (!editing && (["Delete", "Backspace"].includes(event.key) || (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "d")) && selectedNodeIds.size) {
    event.preventDefault();
    deleteSelectedNodes();
  } else if (!editing && (["Delete", "Backspace"].includes(event.key) || (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "d")) && selectedEdgeId) {
    event.preventDefault();
    deleteEdge(selectedEdgeId);
  } else if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d" && selectedNodeIds.size) {
    event.preventDefault();
    duplicateSelectedNodes();
  } else if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c" && selectedNodeIds.size) {
    copySelectedNodes();
  } else if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "x" && selectedNodeIds.size) {
    event.preventDefault();
    cutSelectedNodes();
  } else if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v" && copiedNodes.length) {
    event.preventDefault();
    pasteCopiedNodes();
  } else if (!editing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
    event.preventDefault();
    selectedNodeIds = new Set(state.nodes.map((node) => node.id));
    selectedNodeId = state.nodes.at(-1)?.id || null;
    selectedEdgeId = null;
    render();
  } else if (!editing && !event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "n") {
    event.preventDefault();
    addNode("text");
  } else if (!editing && event.key === "Tab" && selectedNodeIds.size >= 2) {
    event.preventDefault();
    showArrangePanel();
  } else if (!editing && event.key === "Escape") {
    closeContextMenu();
    closeDockPanel();
    closeModal();
    clearNodeSelection();
    selectedEdgeId = null;
    render();
  } else if (!editing && selectedNodeIds.size && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    const before = snapshot();
    const step = event.shiftKey ? 10 : 1;
    for (const node of selectedNodes()) {
      if (event.key === "ArrowLeft") node.x = clamp(node.x - step, 0, WORLD_WIDTH - NODE_WIDTH);
      if (event.key === "ArrowRight") node.x = clamp(node.x + step, 0, WORLD_WIDTH - nodeWidth(node));
      if (event.key === "ArrowUp") node.y = clamp(node.y - step, 0, WORLD_HEIGHT - 180);
      if (event.key === "ArrowDown") node.y = clamp(node.y + step, 0, WORLD_HEIGHT - nodeHeight(node));
    }
    commit(before);
  }
});

document.addEventListener("keyup", (event) => {
  if (event.code !== "Space") return;
  spaceHeld = false;
  viewport.classList.remove("pan-ready");
});

window.addEventListener("blur", () => {
  spaceHeld = false;
  viewport.classList.remove("pan-ready", "is-panning");
});

async function initialize() {
  await ensureAuthenticated();
  const existing = await getProject(currentProjectId);
  if (existing) {
    state = normalizeState(existing.data) || createInitialState();
  } else {
    const projects = await listProjects();
    if (projects.length) {
      currentProjectId = projects[0].id;
      state = normalizeState(projects[0].data) || createInitialState();
    } else {
      state = loadLegacyState() || createInitialState();
      await saveCurrentProject();
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    }
  }
  localStorage.setItem(CURRENT_PROJECT_KEY, currentProjectId);
  render();
  resumeRunningTasks();
}

initialize().catch((error) => {
  console.error(error);
  state = loadLegacyState() || createInitialState();
  render();
  showToast("IndexedDB 不可用，已回退到临时模式");
});
