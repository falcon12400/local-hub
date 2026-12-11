(() => {
  const knownId = (id) => {
    if (typeof id !== "string" || id.length < 3 || id.length > 240 || /[\x00-\x1f\\/%]/.test(id)) return false;
    const separator = id.indexOf(":");
    return separator > 0 && ["claude", "codex", "agy"].includes(id.slice(0, separator)) && id.slice(separator + 1).length > 0;
  };

  // [title](local-hub://conversation/<encodeURIComponent(conversation-id)>)
  const idFromUrl = (value) => {
    try {
      const url = new URL(value);
      if (url.protocol !== "local-hub:" || url.hostname !== "conversation") return null;
      const id = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
      return knownId(id) ? id : null;
    } catch { return null; }
  };

  const pushHistory = (stack, current, target) => current && current !== target ? [...stack, current].slice(-20) : stack;

  globalThis.LocalHubConversationLinks = { idFromUrl, pushHistory };
})();
