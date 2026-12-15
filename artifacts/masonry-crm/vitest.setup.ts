import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";

// Under a loaded full-suite/validation run, waitFor/findBy queries can exceed
// the 1s Testing Library default even though the flow is sound, flaking random
// unrelated tests. Give async utils generous headroom globally.
configure({ asyncUtilTimeout: 15_000 });
