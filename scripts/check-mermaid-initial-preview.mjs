import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const appUrl = "http://127.0.0.1:1420/";
// Run with `pnpm dev` serving the app, then:
// node scripts/check-mermaid-initial-preview.mjs

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not reserve a Chrome debugging port."));
        return;
      }

      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function waitForPage(port) {
  const endpoint = `http://127.0.0.1:${port}/json/list`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const pages = await fetch(endpoint).then((response) => response.json());
      const page = pages.find(
        (candidate) => candidate.type === "page" && candidate.url.startsWith(appUrl),
      );
      if (page) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        return page;
      }
    } catch {
      // Chrome has not opened its debugging endpoint yet.
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error("Chrome did not expose the Mermaid Live page in time.");
}

async function evaluate(webSocketUrl, expression) {
  const socket = new WebSocket(webSocketUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  const result = await new Promise((resolve, reject) => {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      if (message.error) reject(new Error(message.error.message));
      else if (message.result.exceptionDetails) {
        reject(
          new Error(
            message.result.exceptionDetails.exception?.description ??
              message.result.exceptionDetails.text,
          ),
        );
      } else resolve(message.result.result.value);
    });

    socket.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { awaitPromise: true, expression, returnByValue: true },
      }),
    );
  });

  socket.close();
  return result;
}

const clipboardChart = `sequenceDiagram
  participant W as 플러그인 WebView<br/>(홈 URL 10.10.10.20:11000)
  participant S as sample 앱 (태블릿)
  participant P as POS (pc-seller)
  W->>S: target:pos IDENTIFICATION_TOKEN_REQUEST (13:00:31.851)
  S->>P: ON_VERTICAL_MESSAGE 발행 ✅ (31.861)
  P->>S: VERTICAL_MESSAGE (같은 messageId) 응답 ✅ (32.082)
  Note over S: verticalSessionActive == false<br/>→ 웹 중계 안 함
  S->>P: VERTICAL_MESSAGE 응답 status:-1<br/>"표시 중인 커넥트 버티컬 세션 없음"
  Note over P: "Unhandled incoming request type:<br/>VERTICAL_MESSAGE" 경고
  Note over W: 5초 대기 후 "POS 응답 없음" (36.855)`;

const measurementExpression = String.raw`(async () => {
  const { createElement, StrictMode } = (await import('/node_modules/.vite/deps/react.js')).default;
  const { createRoot } = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
  const { MermaidPreview } = await import('/src/features/preview-diagram/ui/mermaid-preview.tsx');
  const source = ${JSON.stringify(clipboardChart)};

  const results = [];
  for (const scenario of ['visible', 'focus', 'visibilitychange', 'no-resize-observer']) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;z-index:100;background:white';
    document.body.append(host);
    const root = createRoot(host);
    let prewarming = scenario !== 'visible';
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalObserver = window.ResizeObserver;
    // Simulate a prewarmed WebView that has an SVG but no measurable viewport.
    // Its DOM layout size stays constant when shown, so no resize is delivered.
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (prewarming && host.contains(this) && this.classList.contains('mermaid-preview')) {
        return new DOMRect(0, 0, 0, 0);
      }
      return originalRect.call(this);
    };
    if (scenario === 'no-resize-observer') window.ResizeObserver = undefined;

    try {
      root.render(createElement(StrictMode, null, createElement(MermaidPreview, { source })));
      let svg;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        svg = host.querySelector('svg[id^="diagram-"]');
        if (svg) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      // Let the initial ResizeObserver delivery happen while still prewarming.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      prewarming = false;
      if (scenario === 'visibilitychange') {
        document.dispatchEvent(new Event('visibilitychange'));
      } else if (scenario !== 'visible') {
        window.dispatchEvent(new Event('focus'));
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

      svg = host.querySelector('svg[id^="diagram-"]');
      const viewport = host.querySelector('.mermaid-preview').getBoundingClientRect();
      const box = svg?.getBoundingClientRect();
      const visibility = svg ? getComputedStyle(svg.parentElement).visibility : null;
      if (!svg || visibility !== 'visible' || box.width <= 0 || box.height <= 0) {
        throw new Error(scenario + ': Initial clipboard preview is blank: ' +
          JSON.stringify({ svg: !!svg, visibility, text: host.innerText.slice(0, 100) }));
      }
      const base = svg.viewBox.baseVal;
      const expectedZoom = Math.min(4, Math.max(0.02,
        Math.min((viewport.width - 96) / base.width, (viewport.height - 96) / base.height)));
      const actualZoom = box.width / base.width;
      if (Math.abs(actualZoom - expectedZoom) > 0.001) {
        throw new Error(scenario + ': Preview was not fitted after reveal: ' +
          JSON.stringify({ actualZoom, expectedZoom }));
      }

      host.querySelector('[aria-label="Zoom in"]').click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const manualWidth = host.querySelector('svg[id^="diagram-"]').getBoundingClientRect().width;
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const refocusedWidth = host.querySelector('svg[id^="diagram-"]').getBoundingClientRect().width;
      if (Math.abs(manualWidth - refocusedWidth) > 0.1) {
        throw new Error(scenario + ': Refocusing reset the manual zoom.');
      }
      results.push({ scenario, visibility, zoom: Math.round(actualZoom * 100) + '%' });
    } finally {
      root.unmount();
      host.remove();
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      window.ResizeObserver = originalObserver;
    }
  }
  return results;
})()`;

const profileDirectory = await mkdtemp(join(tmpdir(), "mermaid-live-initial-preview-"));
const port = await reservePort();
const chrome = spawn(
  chromePath,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,720",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDirectory}`,
    appUrl,
  ],
  { stdio: "ignore" },
);

try {
  const page = await waitForPage(port);
  const result = await evaluate(page.webSocketDebuggerUrl, measurementExpression);
  console.log(JSON.stringify(result, null, 2));
} finally {
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 2_000);
    chrome.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    chrome.kill("SIGTERM");
  });
  await rm(profileDirectory, {
    force: true,
    maxRetries: 5,
    recursive: true,
    retryDelay: 100,
  });
}
