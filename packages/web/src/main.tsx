import { render } from "preact";
import { ready } from "@harelay/protocol";
import { initApp } from "./app";
import { App } from "./ui/App";
import "./styles.css";

await ready;
initApp();
render(<App />, document.getElementById("app")!);
