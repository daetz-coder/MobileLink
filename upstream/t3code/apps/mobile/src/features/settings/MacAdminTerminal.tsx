import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { AppText } from "../../components/ui/AppText";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { Button } from "../../components/ui/Button";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { xtermScript, xtermStyle } from "./xterm.generated";

const shellHtml = [
  '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><style>',
  'html,body,#terminal{margin:0;width:100%;height:100%;background:#141619;overflow:hidden}#terminal{box-sizing:border-box;padding:6px}',
  xtermStyle,
  '</style></head><body><div id="terminal"></div><script>',
  xtermScript.replaceAll("</script", "<\\/script"),
  '</script><script>',
  'const root = document.getElementById("terminal");',
  'const term = new Terminal({fontFamily:"monospace",fontSize:14,scrollback:2000,allowProposedApi:false,theme:{background:"#141619",foreground:"#e9eaee"},cursorBlink:true});',
  'const post = data => window.ReactNativeWebView.postMessage(JSON.stringify(data));',
  'const encoder = new TextEncoder(); const decoder = new TextDecoder(); let tail = "";',
  'term.open(root); term.parser.registerOscHandler(52, () => true);',
  'term.onData(str => post({type:"input",data:btoa(Array.from(encoder.encode(str), c => String.fromCharCode(c)).join(""))}));',
  'function fit() {const font=document.createElement("canvas").getContext("2d");const charW=font?(font.font="14px monospace",font.measureText("W").width||8.4):8.4;const cellH=(term._core&&term._core._renderService&&term._core._renderService.dimensions&&term._core._renderService.dimensions.css&&term._core._renderService.dimensions.css.cell&&term._core._renderService.dimensions.css.cell.height)||17;const cols=Math.max(10,Math.floor((root.clientWidth-12)/charW));const rows=Math.max(5,Math.floor((root.clientHeight-12)/cellH));term.resize(cols,rows);post({type:"size",cols,rows});}',
  'new ResizeObserver(fit).observe(root);',
  'window.mobileLinkWrite = (data,reset) => {if(reset)term.reset();if(typeof data!=="string"||!data)return;const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));term.write(bytes);tail=(tail+decoder.decode(bytes,{stream:true})).slice(-4096);const links=tail.match(/https:\\/\\/[^\\s\\x00-\\x1f<>"\']+/g);if(links)post({type:"link",url:links.at(-1)});};',
  'post({type:"ready"});fit();',
  '</script></body></html>',
].join("");

export type MacAdminRequest = (path: string, init?: RequestInit) => Promise<Response>;
export type MacAdminSession = { id: string; label: string };

type SessionOutput = {
  output: string;
  nextOffset: number;
  lost: boolean;
  exited: boolean;
  exitCode: number | null;
};

function signInUrl(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    return ["auth.openai.com", "auth0.openai.com", "claude.ai", "platform.claude.com", "console.anthropic.com"].includes(url.hostname)
      ? url.href : null;
  } catch {
    return null;
  }
}

export function MacAdminTerminal({ session, request, onClose }: {
  readonly session: MacAdminSession;
  readonly request: MacAdminRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const path = "/session/" + encodeURIComponent(session.id);
  const web = useRef<WebView<object>>(null);
  const writes = useRef(Promise.resolve());
  const requestRef = useRef(request);
  const offsetRef = useRef(0);
  const [ready, setReady] = useState(false);
  const [exited, setExited] = useState(false);
  const [lost, setLost] = useState(false);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [loginLink, setLoginLink] = useState<string>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest request closure without tearing down the live PTY
  useEffect(() => {
    requestRef.current = request;
  }, [request]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- connects this terminal view to its administrator-owned PTY
  useEffect(() => {
    if (!ready) return;
    const controller = new AbortController();
    let next: ReturnType<typeof setTimeout>;
    function poll() {
      void requestRef.current(path + "?offset=" + offsetRef.current, { signal: controller.signal })
        .then((response) => response.json() as Promise<SessionOutput>)
        .then((data) => {
          if (controller.signal.aborted) return;
          const output = typeof data?.output === "string" ? data.output : "";
          const reset = data?.lost === true;
          if (output || reset) {
            web.current?.injectJavaScript("window.mobileLinkWrite(" + JSON.stringify(output) +
              "," + JSON.stringify(reset) + ");true;");
          }
          if (typeof data?.nextOffset === "number" && Number.isFinite(data.nextOffset)) {
            offsetRef.current = data.nextOffset;
          }
          if (data?.exited) {
            setExited(true);
            return;
          }
          next = setTimeout(poll, output ? 100 : 350);
        }).catch(() => {
          if (!controller.signal.aborted) setLost(true);
        });
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(next);
    };
  }, [path, ready, reconnectAttempt]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the server session when leaving the terminal
  useEffect(() => () => { void requestRef.current(path, { method: "DELETE" }).catch(() => {}); }, [path]);

  function send(data: { data: string } | { cols: number; rows: number }) {
    if (exited || lost) return;
    writes.current = writes.current
      .then(() => requestRef.current(path, { method: "POST", body: JSON.stringify(data) }))
      .then(() => undefined, () => { setLost(true); });
  }

  return (
    <Modal animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <SafeAreaProvider style={{ flex: 1 }}>
        <SafeAreaView style={{ flex: 1 }} className="bg-sheet">
          <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
            <SheetHeader title={session.label} presentation="inline" onClose={onClose} />
            <WebView<object>
              ref={web}
              source={{ html: shellHtml }}
              originWhitelist={["about:blank"]}
              onShouldStartLoadWithRequest={(entry) => entry.url === "about:blank"}
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              javaScriptCanOpenWindowsAutomatically={false}
              setSupportMultipleWindows={false}
              keyboardDisplayRequiresUserAction={false}
              onMessage={(message) => {
                try {
                  const data = JSON.parse(message.nativeEvent.data);
                  switch (data.type) {
                    case "ready": setReady(true); break;
                    case "input": if (typeof data.data === "string") send({ data: data.data }); break;
                    case "size": send({ cols: data.cols, rows: data.rows }); break;
                    case "link": { const link = signInUrl(data.url); if (link) setLoginLink(link); break; }
                  }
                } catch {}
              }}
              style={{ flex: 1, backgroundColor: "#141619" }}
            />
            <View className="flex-row flex-wrap items-center gap-2 px-3 pb-2 pt-2">
              {lost || exited ? (
                <>
                  <AppText className="text-foreground-muted">{lost ? gt("Terminal connection ended") : gt("Process finished")}</AppText>
                  {lost && !exited ? (
                    <Button label={gt("Try again")} size="compact" tone="secondary"
                      onPress={() => { setLost(false); setReconnectAttempt((value) => value + 1); }} />
                  ) : null}
                </>
              ) : (
                <>
                  <Button label="Ctrl+C" size="compact" tone="text" onPress={() => send({ data: "Aw==" })} />
                  <Button label="Esc" size="compact" tone="text" onPress={() => send({ data: "Gw==" })} />
                  <Button label="Tab" size="compact" tone="text" onPress={() => send({ data: "CQ==" })} />
                </>
              )}
              {loginLink ? <Button label={gt("Open sign-in link")} size="compact" onPress={() => void tryOpenExternalUrl(loginLink)} /> : null}
            </View>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}
