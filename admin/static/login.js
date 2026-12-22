const code = new URLSearchParams(location.search).get("e");
if (code) {
  const el = document.getElementById("error");
  el.textContent = code === "2" ? "This account can't edit the site." : "Sign-in failed. Try again.";
  el.hidden = false;
  history.replaceState(null, "", "/");
}
