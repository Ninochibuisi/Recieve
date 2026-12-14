import logo from "../../../../brand/recievr-logo.svg?raw";

/**
 * The Recievr logo: the name drawn in money glyphs, from brand/recievr-logo.svg.
 * It takes the colour of the text around it. Reads from about 16 px tall.
 */
export function RecievrLogo({ height = 18, label = "Recievr" }: { height?: number; label?: string }) {
  return <span className="rc-logo" role="img" aria-label={label} style={{ height }} dangerouslySetInnerHTML={{ __html: logo }} />;
}
