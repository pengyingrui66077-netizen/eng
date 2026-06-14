const NODE_WIDTH = 260;
const WORLD_WIDTH = 4000;
const WORLD_HEIGHT = 3000;
const viewport = document.getElementById("shareViewport");
const world = document.getElementById("shareWorld");
const nodesLayer = document.getElementById("shareNodes");
const edgesLayer = document.getElementById("shareEdges");
const pagesLayer = document.getElementById("sharePages");
const message = document.getElementById("shareMessage");
const zoomLabel = document.getElementById("shareZoomLabel");
const token = new URLSearchParams(location.search).get("token") || "";
let project = null;
let activePage = null;
let view = { x: 80, y: 60, zoom: 1 };
let pan = null;

function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
function assetUrl(url) {
  return typeof url === "string" && url.startsWith("/assets/")
    ? `/share-assets/${encodeURIComponent(token)}/${encodeURIComponent(url.slice(8).split("?", 1)[0])}`
    : url;
}

function nodeContent(node) {
  const content = document.createElement("div");
  content.className = `node-content${!node.content && !node.mediaUrl ? " empty" : ""}`;
  const url = assetUrl(node.mediaUrl || "");
  if (["image", "ai-image", "collage"].includes(node.type) && url) {
    const image = document.createElement("img"); image.src = url; image.alt = node.title || "图片"; content.appendChild(image);
  } else if (["video", "ai-video", "slideshow"].includes(node.type) && url) {
    const video = document.createElement("video"); video.src = url; video.controls = true; video.preload = "metadata"; content.appendChild(video);
  } else if (node.type === "audio" && url) {
    const audio = document.createElement("audio"); audio.src = url; audio.controls = true; audio.preload = "metadata"; content.appendChild(audio);
  } else {
    content.textContent = node.content || "暂无内容";
  }
  return content;
}

function edgePath(source, target) {
  const startX = Number(source.x || 0) + NODE_WIDTH;
  const startY = Number(source.y || 0) + 75;
  const endX = Number(target.x || 0);
  const endY = Number(target.y || 0) + 75;
  const distance = Math.max(80, Math.abs(endX - startX) * 0.45);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("class", "connection");
  path.setAttribute("d", `M ${startX} ${startY} C ${startX + distance} ${startY}, ${endX - distance} ${endY}, ${endX} ${endY}`);
  return path;
}

function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
  viewport.style.setProperty("--grid-x", `${view.x % (24 * view.zoom)}px`);
  viewport.style.setProperty("--grid-y", `${view.y % (24 * view.zoom)}px`);
  zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
}

function render() {
  nodesLayer.replaceChildren(); edgesLayer.replaceChildren();
  const nodes = activePage?.nodes || [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const edge of activePage?.edges || []) {
    const source = byId.get(edge.source); const target = byId.get(edge.target);
    if (source && target) edgesLayer.appendChild(edgePath(source, target));
  }
  for (const node of nodes) {
    const element = document.createElement("article");
    element.className = "canvas-node"; element.dataset.type = node.type;
    element.style.left = `${Number(node.x || 0)}px`; element.style.top = `${Number(node.y || 0)}px`;
    const head = document.createElement("header"); head.className = "node-head";
    const kind = document.createElement("span"); kind.className = "node-kind";
    const title = document.createElement("span"); title.className = "node-title"; title.textContent = node.title || "节点";
    head.append(kind, title); element.append(head, nodeContent(node)); nodesLayer.appendChild(element);
  }
  message.textContent = nodes.length ? "" : "此画布暂无节点";
  message.hidden = nodes.length > 0;
  applyView();
}

function renderPages() {
  pagesLayer.replaceChildren();
  const pages = project?.data?.pages || [];
  document.body.classList.toggle("multi-page", pages.length > 1);
  for (const page of pages) {
    const button = document.createElement("button"); button.className = `page-tab${page.id === activePage?.id ? " active" : ""}`;
    button.textContent = page.name || "画布";
    button.addEventListener("click", () => { activePage = page; view = { ...(page.view || { x: 80, y: 60, zoom: 1 }) }; renderPages(); render(); });
    pagesLayer.appendChild(button);
  }
}

function fitView() {
  const nodes = activePage?.nodes || [];
  if (!nodes.length) return;
  const minX = Math.min(...nodes.map((node) => Number(node.x || 0)));
  const minY = Math.min(...nodes.map((node) => Number(node.y || 0)));
  const maxX = Math.max(...nodes.map((node) => Number(node.x || 0) + NODE_WIDTH));
  const maxY = Math.max(...nodes.map((node) => Number(node.y || 0) + 260));
  view.zoom = clamp(Math.min((viewport.clientWidth - 100) / Math.max(1, maxX - minX), (viewport.clientHeight - 100) / Math.max(1, maxY - minY)), .3, 1.5);
  view.x = (viewport.clientWidth - (maxX - minX) * view.zoom) / 2 - minX * view.zoom;
  view.y = (viewport.clientHeight - (maxY - minY) * view.zoom) / 2 - minY * view.zoom;
  applyView();
}

function setZoom(next, clientX = viewport.clientWidth / 2, clientY = viewport.clientHeight / 2) {
  const old = view.zoom; const zoom = clamp(next, .3, 2);
  view.x = clientX - ((clientX - view.x) / old) * zoom;
  view.y = clientY - ((clientY - view.y) / old) * zoom;
  view.zoom = zoom; applyView();
}

viewport.addEventListener("pointerdown", (event) => { if (event.target.closest("video, audio, button")) return; pan = { x: event.clientX, y: event.clientY, viewX: view.x, viewY: view.y }; viewport.setPointerCapture(event.pointerId); viewport.classList.add("is-panning"); });
viewport.addEventListener("pointermove", (event) => { if (!pan) return; view.x = pan.viewX + event.clientX - pan.x; view.y = pan.viewY + event.clientY - pan.y; applyView(); });
viewport.addEventListener("pointerup", () => { pan = null; viewport.classList.remove("is-panning"); });
viewport.addEventListener("wheel", (event) => { event.preventDefault(); const rect = viewport.getBoundingClientRect(); setZoom(view.zoom * (event.deltaY > 0 ? .9 : 1.1), event.clientX - rect.left, event.clientY - rect.top); }, { passive: false });
document.getElementById("shareFit").addEventListener("click", fitView);
document.getElementById("shareZoomIn").addEventListener("click", () => setZoom(view.zoom * 1.15));
document.getElementById("shareZoomOut").addEventListener("click", () => setZoom(view.zoom / 1.15));

async function initialize() {
  if (!token) throw new Error("分享链接无效");
  const response = await fetch(`/api/shares/${encodeURIComponent(token)}`);
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error || "分享加载失败");
  project = result.project;
  const pages = Array.isArray(project.data?.pages) && project.data.pages.length ? project.data.pages : [{ id: "legacy", name: "画布 1", nodes: project.data?.nodes || [], edges: project.data?.edges || [], view: project.data?.view }];
  project.data.pages = pages;
  activePage = pages.find((page) => page.id === project.data.activePageId) || pages[0];
  view = { ...(activePage.view || { x: 80, y: 60, zoom: 1 }) };
  document.getElementById("shareTitle").textContent = project.name || "共享画布";
  document.title = `${project.name || "共享画布"} - Open Canvas Studio`;
  document.getElementById("shareExpiry").textContent = result.expiresAt ? `有效期至 ${new Date(result.expiresAt * 1000).toLocaleDateString()}` : "长期有效";
  renderPages(); render(); requestAnimationFrame(fitView);
}

initialize().catch((error) => { message.textContent = error.message; message.hidden = false; });
