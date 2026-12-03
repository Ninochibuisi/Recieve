// A merchant page using the drop-in SDK. In production the checkout URL comes
// from the merchant's server, which created the session with its secret key.
import { Recieve } from "@recieve/js";

const status = document.getElementById("status")!;
document.getElementById("buy")!.addEventListener("click", () => {
  status.textContent = "";
  Recieve.open({
    url: `${location.origin}/?session=sess_demo000001`,
    onComplete: () => {
      status.textContent = "Payment received. Confirming your order...";
    },
    onClose: () => {
      if (!status.textContent) status.textContent = "Checkout closed.";
    },
  });
});
