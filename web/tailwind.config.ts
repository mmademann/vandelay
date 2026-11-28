import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      // Greyscale, deliberately. The old palette was a near-black ground (tinted blue at
      // hue 240) under a neon teal accent, and with 175 uses that accent was most of what
      // you saw. Lifting the ground out of black and draining the accent to a light grey
      // leaves colour to mean something: red for recording, orange for the tempo anchor,
      // amber for a warning. Nothing else gets to shout.
      colors: {
        // Wide, not middling. A greyscale UI gets its pop from the distance between the
        // ground and everything on it — a flat mid-grey with mid-grey cards on it reads as
        // fog, which is what a first pass at 15/24/36 did. Dark ground, clearly lighter
        // panels, borders bright enough to draw the layout on their own, pure white type.
        background: "hsl(0 0% 8%)",
        foreground: "hsl(0 0% 100%)",
        muted: "hsl(0 0% 22%)",
        accent: "hsl(0 0% 100%)",
        border: "hsl(0 0% 45%)",
      },
    },
  },
  plugins: [],
} satisfies Config;
