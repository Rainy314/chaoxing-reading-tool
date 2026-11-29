(() => {
  "use strict";

  const transferKey = "__cx_reading_assistant_transition_v1";
  const bottomWait = 3500;
  const transitionTimeout = 12000;
  const backgroundInterval = 1000;
  const nextLabels = /^(下一章|下一章节|下一节|下一个章节)\s*[›»>→]?$|^[›»>→]\s*(下一章|下一章节|下一节|下一个章节)$/;
  const topicPagerLabel = /^[‹«›»<>←→\s]*(上一页|下一页)[‹«›»<>←→\s]*$/;
  const sectionLabel = /^\d+(?:\.\d+)+\s*[^.\d\s]/;
  const controls = "a, button, [role=button], [rel=next], [onclick], [tabindex]";
  const fields = {};
  let panel, status, startButton, pauseButton, stopButton;
  let session = null;
  let paused = false;
  let frozen = false;
  let frame = null;
  let backgroundTimer = null;
  let lastFrame = null;
  let bottomSince = null;
  let scrollCarry = 0;
  let pending = null;
  let missingSince = null;

  function visible(element) {
    const { width, height } = element.getBoundingClientRect();
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    return width > 0 && height > 0 && style.visibility === "visible";
  }

  function documents(doc = document) {
    const result = [doc];
    for (const iframe of doc.querySelectorAll("iframe")) {
      if (iframe.contentDocument && visible(iframe)) {
        result.push(...documents(iframe.contentDocument));
      }
    }
    return result;
  }

  function topicSection(url) {
    if (url.origin !== location.origin ||
        !/\/ztnodedetailcontroller\/visitnodedetail\/?$/i.test(url.pathname)) return null;
    const course = url.searchParams.get("courseId");
    const id = url.searchParams.get("knowledgeId");
    return course && id ? { course, id } : null;
  }

  function topicPage(docs) {
    for (const doc of docs) {
      const current = topicSection(new URL(doc.URL));
      if (!current) continue;
      const sections = new Map();
      let next = null;
      let footer = null;
      for (const element of doc.querySelectorAll("a, button, [role=button]")) {
        const label = element.textContent.trim();
        const pager = [label, element.getAttribute("aria-label"), element.title]
          .map(text => text?.trim().match(topicPagerLabel)?.[1]).find(Boolean);
        const directoryEntry = sectionLabel.test(label);
        if (!pager && !directoryEntry) continue;
        const href = element.matches("a[href]") ? URL.parse(element.href) : null;
        const destination = href && topicSection(href);
        if (directoryEntry && destination?.course === current.course && !sections.has(destination.id)) {
          sections.set(destination.id, element);
        }
        if (!pager || !visible(element)) continue;
        footer = element;
        if (pager === "下一页") next = { element, destination };
      }
      return { doc, current, sections, next, footer };
    }
    return null;
  }

  function topicScrollTarget(topic) {
    for (let element = topic.footer?.parentElement; element; element = element.parentElement) {
      const overflow = topic.doc.defaultView.getComputedStyle(element).overflowY;
      if (/^(auto|scroll|overlay)$/.test(overflow) && element.scrollHeight > element.clientHeight) {
        return element;
      }
    }
    return topic.doc.scrollingElement;
  }

  function scrollTarget(docs, topic) {
    if (session.config.region) {
      for (const doc of docs) {
        const element = doc.querySelector(session.config.region);
        if (element && visible(element)) return element;
      }
      return null;
    }

    if (topic?.footer) return topicScrollTarget(topic);

    let best = null;
    let bestArea = 0;
    for (const doc of docs) {
      for (const element of [doc.scrollingElement, ...doc.querySelectorAll("main, article, section, div")]) {
        if (!element || element.scrollHeight - element.clientHeight < 4 || !visible(element)) continue;
        const overflow = doc.defaultView.getComputedStyle(element).overflowY;
        if (element !== doc.scrollingElement && !/^(auto|scroll|overlay)$/.test(overflow)) continue;
        const area = element.clientWidth * element.clientHeight;
        if (area >= bestArea) {
          best = element;
          bestArea = area;
        }
      }
    }
    if (best) return best;
    const next = findControl(docs, session.config.next);
    return next ? next.ownerDocument.scrollingElement : null;
  }

  function findControl(docs, selector) {
    const matches = [];
    for (const doc of docs) {
      for (const element of doc.querySelectorAll(selector || controls)) {
        if (!visible(element)) continue;
        if (selector || [
          element.getAttribute("aria-label"), element.title, element.textContent.trim(),
        ].some(label => nextLabels.test(label || ""))) {
          matches.push(element);
        }
      }
    }
    const distinct = matches.filter(element => !matches.some(other => other !== element && other.contains(element)));
    return distinct.length === 1 ? distinct[0] : distinct.length > 1 ? false : null;
  }

  function disabled(element) {
    return element.closest(":disabled, [aria-disabled=true], [disabled], .disabled");
  }

  function turnTopicPage(topic, region) {
    const { current, sections, next } = topic;
    const lastId = [...sections.keys()].at(-1);
    const first = sections.values().next().value;
    if (next?.destination?.course === current.course && next.destination.id !== current.id) {
      if (disabled(next.element)) throw new Error("页底「下一页」暂不可用，已停止。");
      navigate(region, next.element, false);
      return;
    }
    if (!first || current.id !== lastId) {
      throw new Error("无法确认已读到末节，已停止。请检查页底「下一页」是否可用。");
    }
    if (first === sections.get(current.id)) {
      region.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    navigate(region, first, true);
  }

  function signature(region) {
    if (!region) return "";
    const content = region === region.ownerDocument.scrollingElement ? region.ownerDocument.body : region;
    const text = content?.textContent || "";
    const images = content?.getElementsByTagName("img");
    return [
      location.href, region.ownerDocument.URL, region.scrollHeight,
      text.trim().slice(0, 400), text.trim().slice(-400),
      images?.[0]?.getAttribute("src"), images?.[images.length - 1]?.getAttribute("src"),
    ].join("\n");
  }

  function clearTransfer() {
    try {
      sessionStorage.removeItem(transferKey);
    } catch {
      // The browser may disable session storage for this page.
    }
  }

  function saveTransfer(expectedUrl) {
    try {
      sessionStorage.setItem(transferKey, JSON.stringify({
        session, expectedUrl, expires: Date.now() + (session.config.background ? 90000 : transitionTimeout),
      }));
    } catch {
      throw new Error("浏览器未开放会话存储，无法在整页换章后续跑。");
    }
  }

  function reachedTransferPage(expectedUrl) {
    if (!expectedUrl || expectedUrl === location.href) return true;
    const expected = topicSection(new URL(expectedUrl));
    const current = topicSection(new URL(location.href));
    return Boolean(expected && current && expected.course === current.course && expected.id === current.id);
  }

  function navigate(region, control, restarting) {
    const anchor = control?.closest("a[href]");
    const href = anchor?.getAttribute("href");
    const target = anchor && (anchor.target || anchor.ownerDocument.querySelector("base[target]")?.target);
    if (target && target !== "_self") throw new Error("换章链接会打开其他窗口。请选择在当前页换章的控件。");

    let url = null;
    if (href && href !== "#" && !/^javascript:/i.test(href)) url = new URL(anchor.href);
    if (!control && restarting) url = new URL(session.firstUrl);
    if (url && url.origin !== location.origin) throw new Error("换章链接跨域，已停止。");

    pending = { before: signature(region), region, waited: 0 };
    saveTransfer(anchor && anchor.ownerDocument !== document ? null : url?.href);
    setStatus(restarting ? "正在返回第一章…" : "正在进入下一章…");
    if (control) control.click();
    else location.assign(url.href);
  }

  function setStatus(message) {
    if (status.textContent !== message) status.textContent = message;
  }

  function formatTime(seconds) {
    const whole = Math.ceil(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  }

  function stop(message) {
    session = null;
    paused = false;
    pending = null;
    clearTransfer();
    resetFrame();
    setRunning(false);
    setStatus(message);
  }

  function resetFrame() {
    if (frame !== null) cancelAnimationFrame(frame);
    if (backgroundTimer !== null) clearTimeout(backgroundTimer);
    frame = backgroundTimer = lastFrame = bottomSince = missingSince = null;
    scrollCarry = 0;
  }

  function setRunning(running) {
    for (const field of Object.values(fields)) field.disabled = running;
    startButton.disabled = running;
    pauseButton.disabled = stopButton.disabled = !running;
    pauseButton.textContent = paused ? "继续" : "暂停";
  }

  let docs = [];
  let topic = null;
  let region = null;
  let lastScan = -Infinity;

  function inForeground() {
    return !document.hidden && document.hasFocus();
  }

  function canRun() {
    return session && !paused && !frozen && (session.config.background || inForeground());
  }

  function tick(now) {
    frame = null;
    if (!canRun()) return;
    const elapsed = lastFrame === null ? 0 : (now - lastFrame) / 1000;
    const readingTime = document.hidden ? elapsed : Math.min(elapsed, 0.25);
    // A delayed background callback should not skip a large part of the page.
    const scrollTime = document.hidden ? Math.min(elapsed, 1.25) : readingTime;
    lastFrame = now;
    try {
      if (now - lastScan >= 500 || !region?.isConnected) {
        docs = documents();
        topic = topicPage(docs);
        region = scrollTarget(docs, topic);
        lastScan = now;
      }
      if (pending) {
        pending.waited += readingTime * 1000;
        if (region && pending.waited >= 1000 &&
            (region !== pending.region || signature(region) !== pending.before)) {
          region.scrollTo({ top: 0, behavior: "instant" });
          pending = null;
          clearTransfer();
        } else if (pending.waited >= transitionTimeout) {
          throw new Error("换章后未检测到正文变化，请检查下一章和第一章控件。");
        }
      } else if (!region) {
        missingSince ??= now;
        if (now - missingSince >= transitionTimeout) {
          throw new Error("找不到可滚动正文。请检查正文选择器或阅读器是否跨域嵌入。");
        }
        setStatus("正在等待阅读正文…");
      } else {
        missingSince = null;
        session.remaining = Math.max(0, session.remaining - readingTime);
        if (session.remaining === 0) {
          stop("已达到设定的助手运行时长。请在学习通查看平台记录。");
          return;
        }
        const mode = inForeground() ? "前台运行" : "后台运行";
        setStatus(`助手剩余 ${formatTime(session.remaining)}（${mode}）`);
        const atBottom = region.scrollTop + region.clientHeight >= region.scrollHeight - 2;
        if (atBottom) {
          bottomSince ??= now;
          if (now - bottomSince >= bottomWait) {
            if (topic && !session.config.next && !session.config.first) {
              turnTopicPage(topic, region);
            } else {
              turnGenericPage(region);
            }
            bottomSince = null;
            scrollCarry = 0;
          }
        } else {
          bottomSince = null;
          scrollCarry += session.config.speed * scrollTime;
          const pixels = Math.floor(scrollCarry);
          if (pixels > 0) {
            region.scrollBy({ top: pixels, behavior: "instant" });
            scrollCarry -= pixels;
          }
        }
      }
      wake();
    } catch (error) {
      stop(error.message);
    }
  }

  function turnGenericPage(region) {
    const next = findControl(docs, session.config.next);
    if (next === false) throw new Error("找到多个下一章控件，请填写更精确的选择器。");
    if (next && !disabled(next)) {
      session.advanced = true;
      navigate(region, next, false);
    } else if (session.config.first && session.advanced) {
      const first = findControl(docs, session.config.first);
      if (!first || disabled(first)) throw new Error("找不到唯一可用的第一章控件。");
      session.advanced = false;
      navigate(region, first, true);
    } else if (location.href === session.firstUrl) {
      if (session.advanced) throw new Error("此阅读器换章后地址不变。请设置第一章控件。");
      if (!next && session.config.next) throw new Error("找不到指定的下一章控件。");
      region.scrollTo({ top: 0, behavior: "instant" });
    } else {
      session.advanced = false;
      navigate(region, null, true);
    }
  }

  function wake() {
    if (!canRun() || frame !== null || backgroundTimer !== null) return;
    if (document.hidden) {
      backgroundTimer = setTimeout(() => {
        backgroundTimer = null;
        tick(performance.now());
      }, backgroundInterval);
    } else {
      frame = requestAnimationFrame(tick);
    }
  }

  function activate(newSession) {
    session = newSession;
    paused = false;
    region = null;
    resetFrame();
    setRunning(true);
    setStatus("正在等待阅读正文…");
    wake();
  }

  function showPanel() {
    if (panel) {
      panel.hidden = false;
      return;
    }
    panel = document.createElement("div");
    panel.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647";
    const shadow = panel.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        form { background:#fff; color:#18253a; border:1px solid #bccada; border-radius:12px;
          box-shadow:0 6px 24px #1233; width:268px; max-width:calc(100vw - 64px); padding:14px;
          font:14px/1.5 system-ui,sans-serif; }
        header, .actions { display:flex; align-items:center; justify-content:space-between; gap:6px; }
        label { display:flex; align-items:center; justify-content:space-between; gap:6px; margin:6px 0; }
        input { width:96px; padding:3px 5px; font:inherit; }
        input[type=checkbox] { width:auto; }
        details input { width:122px; }
        button { cursor:pointer; font:inherit; }
        button:disabled { cursor:default; }
        details, [role=status] { margin:8px 0; }
        [role=status] { min-height:21px; overflow-wrap:anywhere; }
      </style>
      <form>
        <header><strong>超星阅读助手</strong><button type="button" id="close" aria-label="隐藏面板">×</button></header>
        <label>运行分钟 <input id="minutes" type="number" value="30" min="0.1" max="720" step="0.1" required></label>
        <label>滚动速度（像素/秒） <input id="speed" type="number" value="25" min="1" max="500" required></label>
        <label>允许后台运行 <input id="background" type="checkbox"></label>
        <details>
          <summary>自定义 CSS 选择器</summary>
          <label>正文滚动区 <input id="region" placeholder="自动识别"></label>
          <label>下一章 <input id="next" placeholder="自动识别"></label>
          <label>第一章 <input id="first" placeholder="留空用起始页"></label>
        </details>
        <div class="actions">
          <button id="start">开始</button>
          <button id="pause" type="button">暂停</button>
          <button id="stop" type="button">停止</button>
        </div>
        <div role="status">请先打开书籍正文，再点击开始。</div>
      </form>`;
    for (const name of ["minutes", "speed", "background", "region", "next", "first"]) {
      fields[name] = shadow.getElementById(name);
    }
    status = shadow.querySelector("[role=status]");
    startButton = shadow.getElementById("start");
    pauseButton = shadow.getElementById("pause");
    stopButton = shadow.getElementById("stop");
    setRunning(false);
    shadow.getElementById("close").onclick = () => { panel.hidden = true; };
    pauseButton.onclick = () => {
      paused = !paused;
      resetFrame();
      setRunning(true);
      if (paused) setStatus(`已暂停，剩余 ${formatTime(session.remaining)}。`);
      else wake();
    };
    stopButton.onclick = () => stop("已停止。");
    shadow.querySelector("form").onsubmit = event => {
      event.preventDefault();
      if (session) return;
      const config = {
        minutes: fields.minutes.valueAsNumber,
        speed: fields.speed.valueAsNumber,
        background: fields.background.checked,
        region: fields.region.value.trim(),
        next: fields.next.value.trim(),
        first: fields.first.value.trim(),
      };
      try {
        for (const selector of [config.region, config.next, config.first]) {
          if (selector) document.querySelector(selector);
        }
      } catch {
        setStatus("CSS 选择器格式无效。");
        return;
      }
      activate({ config, firstUrl: location.href, remaining: config.minutes * 60 });
    };
    document.documentElement.append(panel);
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message.type === "open-reader-panel") showPanel();
  });
  function updateForeground() {
    resetFrame();
    if (session && !paused && !session.config.background && !inForeground()) {
      setStatus("已离开前台，助手计时暂停。");
    }
    wake();
  }

  document.addEventListener("visibilitychange", updateForeground);
  document.addEventListener("freeze", () => {
    frozen = true;
    resetFrame();
  });
  document.addEventListener("resume", () => {
    frozen = false;
    wake();
  });
  window.addEventListener("focus", updateForeground);
  window.addEventListener("blur", updateForeground);
  window.addEventListener("pagehide", () => {
    // A page returned from the back-forward cache should not restart its old loop.
    if (session) {
      session = pending = null;
      resetFrame();
      setRunning(false);
      setStatus("已离开阅读页。请从第一章重新开始。");
    }
  });

  try {
    const transfer = JSON.parse(sessionStorage.getItem(transferKey));
    clearTransfer();
    if (transfer?.expires > Date.now() && transfer.session?.remaining > 0 &&
        reachedTransferPage(transfer.expectedUrl)) {
      showPanel();
      for (const [name, field] of Object.entries(fields)) {
        if (name === "background") field.checked = Boolean(transfer.session.config.background);
        else field.value = transfer.session.config[name];
      }
      activate(transfer.session);
    }
  } catch {
    clearTransfer();
  }
})();
