// Inline icons (24-unit grid, drawn with the text colour), so the UI needs no image files.

const svg = (children: preact.ComponentChildren, size = 18) => (
  <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {children}
  </svg>
);

/** The logger: a list. */
export const IconList = () =>
  svg(
    <>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <circle cx="4.5" cy="6" r="1" />
      <circle cx="4.5" cy="12" r="1" />
      <circle cx="4.5" cy="18" r="1" />
    </>,
  );

/** The Doctor: a heartbeat. */
export const IconPulse = () => svg(<path d="M3 12h4l2-5 4 10 2-5h6" />);

/** The dashboard: sliders. */
export const IconSliders = () =>
  svg(
    <>
      <path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1" />
      <circle cx="15" cy="6" r="2" />
      <circle cx="9" cy="12" r="2" />
      <circle cx="17" cy="18" r="2" />
    </>,
  );

/** Block element: a crosshair. */
export const IconTarget = () =>
  svg(
    <>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
    </>,
    20,
  );

/** Zap: a lightning bolt. */
export const IconZap = () => svg(<path d="M13 2 4 14h7l-1 8 9-12h-7z" />, 20);

/** Show hidden: an eye. */
export const IconEye = () =>
  svg(
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>,
    20,
  );

/** On/off. */
export const IconPower = () =>
  svg(
    <>
      <path d="M12 3v8" />
      <path d="M6.3 6.3a8 8 0 1 0 11.4 0" />
    </>,
    16,
  );

/** Pause. */
export const IconPause = () => svg(<path d="M9 5v14M15 5v14" />, 16);

/** Play (resume). */
export const IconPlay = () => svg(<path d="M7 5l12 7-12 7z" />, 16);
