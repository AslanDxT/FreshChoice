// Fresh Choice brand mark, exported from the approved logo files. Do not edit the path data by
// hand; export it again from the logo files instead.
// Colours come from the --logo-* tokens, so the mark follows light and dark mode.

const SYMBOL = {
  master: {
    fruit: 'M233.98 107.37A113.21 113.21 0 1 1 151.52 24.92L139.35 73.74A62.89 62.89 0 1 0 185.16 119.55Z',
    leaf: 'M162.68 102.42A88.41 88.41 0 0 1 246.77 2.21A101.46 101.46 0 0 1 162.68 102.42Z',
  },
  // Heavier ring and wider gaps for 32 px and below, so the leaf never fuses with the ring.
  small: {
    fruit: 'M236.33 118.46A113.4 113.4 0 1 1 139.82 21.95L131.75 79.34A55.44 55.44 0 1 0 178.94 126.52Z',
    leaf: 'M168.44 96.98A73.77 73.77 0 0 1 247.81 2.39A82.61 82.61 0 0 1 168.44 96.98Z',
  },
};

const WORDMARK = {
  width: 947.45,
  height: 103.60,
  d: 'M0 1.8L16 1.8L16 101.8L0 101.8ZM0 1.8L54 1.8L54 15.8L0 15.8ZM0 43.3L48 43.3L48 57.3L0 57.3ZM71.5 1.8L87.5 1.8L87.5 101.8L71.5 101.8ZM71.5 1.8L106 1.8L106 15.8L71.5 15.8ZM71.5 42.8L106 42.8L106 56.8L71.5 56.8ZM105.5 1.8A28.5 27.5 0 0 1 105.5 56.8L105.5 42.8A12 13.5 0 0 0 105.5 15.8ZM99.5 42.8L117.11 42.8L137.5 101.8L119.89 101.8ZM154.5 1.8L170.5 1.8L170.5 101.8L154.5 101.8ZM154.5 1.8L209.5 1.8L209.5 15.8L154.5 15.8ZM154.5 43.3L204.5 43.3L204.5 57.3L154.5 57.3ZM154.5 87.8L209.5 87.8L209.5 101.8L154.5 101.8ZM256.75 56.4A30 28.2 0 1 1 278.88 9.42L267.29 19.15A14 14.2 0 1 0 256.62 42.4ZM256.23 42.4A32.5 30.6 0 1 1 232.24 93.36L243.83 83.63A16.5 16.6 0 1 0 256.36 56.4ZM309 1.8L325 1.8L325 101.8L309 101.8ZM365 1.8L381 1.8L381 101.8L365 101.8ZM309 43.3L381 43.3L381 57.3L309 57.3ZM518.97 87.77A50 51.8 0 1 1 518.97 15.83L507.72 27.08A33 37.3 0 1 0 507.72 76.52ZM537.97 1.8L553.97 1.8L553.97 101.8L537.97 101.8ZM593.97 1.8L609.97 1.8L609.97 101.8L593.97 101.8ZM537.97 43.3L609.97 43.3L609.97 57.3L537.97 57.3ZM730.47 51.8A50 51.8 0 0 1 630.47 51.8A50 51.8 0 0 1 730.47 51.8ZM713.47 51.8A33 37.3 0 0 0 647.47 51.8A33 37.3 0 0 0 713.47 51.8ZM750.97 1.8L766.97 1.8L766.97 101.8L750.97 101.8ZM873.45 87.77A50 51.8 0 1 1 873.45 15.83L862.19 27.08A33 37.3 0 1 0 862.19 76.52ZM892.45 1.8L908.45 1.8L908.45 101.8L892.45 101.8ZM892.45 1.8L947.45 1.8L947.45 15.8L892.45 15.8ZM892.45 43.3L942.45 43.3L942.45 57.3L892.45 57.3ZM892.45 87.8L947.45 87.8L947.45 101.8L892.45 101.8Z',
};

/** The symbol: a coral C completed by a leaf. Decorative unless a label is given. */
export function BrandSymbol({ size = 34, label }: { size?: number; label?: string }) {
  const cut = size <= 32 ? SYMBOL.small : SYMBOL.master;
  return (
    <svg
      className="brand-symbol"
      viewBox="0 0 256 256"
      width={size}
      height={size}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path className="brand-fruit" d={cut.fruit} />
      <path className="brand-leaf" d={cut.leaf} />
    </svg>
  );
}

/** The FRESH CHOICE wordmark (custom capitals, drawn as outlines). `height` is the cap height in px. */
export function BrandWordmark({ height = 13, label = 'Fresh Choice' }: { height?: number; label?: string }) {
  return (
    <svg
      className="brand-wordmark"
      viewBox={`0 0 ${WORDMARK.width} ${WORDMARK.height}`}
      width={Math.round((WORDMARK.width / WORDMARK.height) * height)}
      height={height}
      role="img"
      aria-label={label}
      focusable="false"
    >
      <path d={WORDMARK.d} />
    </svg>
  );
}
