const vscode = require("vscode");
const path = require("path");
const fs = require("fs");

const HISTORY_KEY = "squirrelCompass.history";

let chatViewProvider = null;

function activate(context) {
  chatViewProvider = new SquirrelChatViewProvider(context);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      "squirrelCompass.chatView",
      chatViewProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("squirrelCompass.openPanel", () => {
      vscode.commands.executeCommand("squirrelCompass.chatView.focus");
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("squirrelCompass.reviewCurrentFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) { vscode.window.showWarningMessage("열려있는 파일이 없어요! 🐿️"); return; }
      const doc = editor.document;
      await vscode.commands.executeCommand("squirrelCompass.chatView.focus");
      setTimeout(() => {
        chatViewProvider?.sendReviewRequest([{
          fileName: path.basename(doc.fileName),
          code: doc.getText(),
          lang: doc.languageId,
        }]);
      }, 300);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("squirrelCompass.reviewSelectedFiles", async (_, selectedFiles) => {
      const uris = selectedFiles || [];
      if (!uris.length) { vscode.window.showWarningMessage("파일을 선택해주세요! 🐿️"); return; }
      const langMap = { js:"javascript",ts:"typescript",py:"python",java:"java",cpp:"cpp",c:"c",go:"go",rs:"rust",rb:"ruby",php:"php",cs:"csharp",html:"html",css:"css",vue:"vue",jsx:"jsx",tsx:"tsx" };
      const files = [];
      for (const uri of uris) {
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.type === vscode.FileType.File) {
            const bytes = await vscode.workspace.fs.readFile(uri);
            const ext = path.extname(uri.fsPath).slice(1);
            files.push({ fileName: path.basename(uri.fsPath), code: Buffer.from(bytes).toString("utf8"), lang: langMap[ext] || ext });
          }
        } catch(e) { console.error("파일 읽기 실패:", e); }
      }
      if (!files.length) { vscode.window.showWarningMessage("읽을 수 있는 파일이 없어요! 🐿️"); return; }
      await vscode.commands.executeCommand("squirrelCompass.chatView.focus");
      setTimeout(() => chatViewProvider?.sendReviewRequest(files), 300);
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("squirrelCompass.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        prompt: "Gemini API 키를 입력해주세요 (https://aistudio.google.com/app/apikey)",
        password: true, placeHolder: "AIza...",
      });
      if (key) {
        await vscode.workspace.getConfiguration("squirrelCompass").update("geminiApiKey", key, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage("API 키가 저장되었어요! 🌰");
        chatViewProvider?.notifyApiKeySet();
      }
    })
  );
}

// ── 히스토리 ──────────────────────────────────────────
function loadHistory(ctx) {
  try { return JSON.parse(ctx.globalState.get(HISTORY_KEY, "[]")); } catch { return []; }
}
function saveHistoryEntry(ctx, entry) {
  entry.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const list = loadHistory(ctx);
  list.unshift(entry);
  ctx.globalState.update(HISTORY_KEY, JSON.stringify(list.slice(0, 200)));
  return entry;
}
function deleteHistoryEntry(ctx, id) {
  ctx.globalState.update(HISTORY_KEY, JSON.stringify(loadHistory(ctx).filter(e => e.id !== id)));
}
function clearHistory(ctx) {
  ctx.globalState.update(HISTORY_KEY, "[]");
}

// ── WebView Provider ───────────────────────────────────
class SquirrelChatViewProvider {
  constructor(context) { this.context = context; this._view = null; }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    webviewView.webview.html = this._getHtml();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      const ctx = this.context;
      switch (msg.type) {
        case "getApiKey": {
          const key = vscode.workspace.getConfiguration("squirrelCompass").get("geminiApiKey") || "";
          webviewView.webview.postMessage({ type: "apiKey", key });
          webviewView.webview.postMessage({ type: "loadHistory", history: loadHistory(ctx) });
          break;
        }
        case "saveApiKey": {
          await vscode.workspace.getConfiguration("squirrelCompass").update("geminiApiKey", msg.key, vscode.ConfigurationTarget.Global);
          webviewView.webview.postMessage({ type: "apiKeySaved" });
          webviewView.webview.postMessage({ type: "loadHistory", history: loadHistory(ctx) });
          vscode.window.showInformationMessage("API 키가 저장되었어요! 🌰");
          break;
        }
        case "openApiKeyPage":
          vscode.env.openExternal(vscode.Uri.parse("https://aistudio.google.com/app/apikey"));
          break;
        case "callGemini": {
          const apiKey = vscode.workspace.getConfiguration("squirrelCompass").get("geminiApiKey") || "";
          if (!apiKey) { webviewView.webview.postMessage({ type: "geminiError", requestId: msg.requestId, error: "API 키가 없어요!" }); return; }
          try {
            const result = await callGeminiApi(apiKey, msg.contents, msg.systemPrompt);
            webviewView.webview.postMessage({ type: "geminiResult", requestId: msg.requestId, content: result });
          } catch(e) {
            webviewView.webview.postMessage({ type: "geminiError", requestId: msg.requestId, error: e.message });
          }
          break;
        }
        case "saveHistory": {
          const entry = saveHistoryEntry(ctx, msg.entry);
          webviewView.webview.postMessage({ type: "historySaved", tempId: msg.entry.tempId, id: entry.id });
          break;
        }
        case "deleteHistory": deleteHistoryEntry(ctx, msg.id); break;
        case "clearHistory": clearHistory(ctx); break;
        case "reviewCurrentFile": vscode.commands.executeCommand("squirrelCompass.reviewCurrentFile"); break;
        case "copyToClipboard":
          await vscode.env.clipboard.writeText(msg.text);
          vscode.window.showInformationMessage("📋 클립보드에 복사됐어요!");
          break;
        case "openInEditor": {
          const doc = await vscode.workspace.openTextDocument({ content: msg.text, language: "markdown" });
          vscode.window.showTextDocument(doc);
          break;
        }
      }
    });
  }

  sendReviewRequest(files) { this._view?.webview.postMessage({ type: "reviewFiles", files }); }
  notifyApiKeySet() { this._view?.webview.postMessage({ type: "apiKeySaved" }); }
  _getHtml() { return fs.readFileSync(path.join(this.context.extensionPath, "src", "webview.html"), "utf8"); }
}

// ── Gemini API ─────────────────────────────────────────
async function callGeminiApi(apiKey, contents, systemPrompt) {
  const https = require("https");
  const modelName = await getBestFlashModel(apiKey);
  const body = JSON.stringify({
    system_instruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
    contents,
    generationConfig: { maxOutputTokens: 8192, temperature: 0.7 },
  });
  return new Promise((resolve, reject) => {
    const url = new URL(`https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`);
    const req = https.request({
      hostname: url.hostname, path: url.pathname + url.search, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const p = JSON.parse(data);
          if (p.error) reject(new Error(p.error.message));
          else resolve(p.candidates?.[0]?.content?.parts?.[0]?.text || "");
        } catch(e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.write(body); req.end();
  });
}

async function getBestFlashModel(apiKey) {
  const https = require("https");
  return new Promise((resolve) => {
    const url = new URL(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
    const req = https.request({ hostname: url.hostname, path: url.pathname + url.search, method: "GET" }, (res) => {
      let data = "";
      res.on("data", c => data += c);
      res.on("end", () => {
        try {
          const models = (JSON.parse(data).models || []).map(m => m.name.replace("models/",""))
            .filter(n => n.includes("flash") && !n.includes("lite") && !n.includes("8b") && !n.includes("thinking"))
            .sort().reverse();
          resolve(models[0] || "gemini-2.0-flash");
        } catch { resolve("gemini-2.0-flash"); }
      });
    });
    req.on("error", () => resolve("gemini-2.0-flash"));
    req.end();
  });
}

function deactivate() {}
module.exports = { activate, deactivate };
