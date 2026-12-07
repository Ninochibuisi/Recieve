import logo from "../../../../brand/recieve-logo.svg?raw";

/**
 * The Recieve logo: the name drawn in money glyphs, from brand/recieve-logo.svg.
 * It takes the colour of the text around it. Reads from about 16 px tall.
 */
export function RecieveLogo({ height = 18, label = "Recieve" }: { height?: number; label?: string }) {
  return <span className="rc-logo" role="img" aria-label={label} style={{ height }} dangerouslySetInnerHTML={{ __html: logo }} />;
}
