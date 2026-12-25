// The document service of the Files tabs (docview-daemon.mjs): file-editor starts it and draws its pages. Draws nothing.
import { View, div } from "gpui-kit";

export default class DocView extends View {
  render() {
    return div();
  }
}
