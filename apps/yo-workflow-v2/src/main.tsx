import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import "./style.css";
import { createRoot } from "react-dom/client";
import { Playground } from "./Playground.tsx";

createRoot(document.getElementById("app")!).render(<Playground />);
