import icon from "../../../brand/recievr-icon.svg?raw";
import logo from "../../../brand/recievr-logo.svg?raw";

/** The Recievr logo: the name drawn in money glyphs, from brand/recievr-logo.svg. Takes the text colour. */
export function Logo({ height = 22 }: { height?: number }) {
  return <span className="logo" role="img" aria-label="Recievr" style={{ height }} dangerouslySetInnerHTML={{ __html: logo }} />;
}

/** The tab icon, the R in the same dots, for places too narrow for the name. */
export function LogoIcon({ size = 40 }: { size?: number }) {
  return <span className="logo-icon" aria-hidden="true" style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: icon }} />;
}
