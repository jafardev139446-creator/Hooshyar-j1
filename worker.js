export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    try {
      // وضعیت سلامت سیستم و هوش مصنوعی (برای اپ ادمین و اپ عمومی)
      if (url.pathname === "/api/health" && request.method === "GET") {
        const hasGeminiKey = Boolean(env.GEMINI_API_KEY);
        const hasDb = Boolean(env.DB);
        const tehranDate = getTehranDateString();
        return jsonResponse({
          ok: hasGeminiKey && hasDb,
          ai_name: "هوش‌یار j1.0",
          tehran_date: tehranDate,
          gemini_configured: hasGeminiKey,
          database_configured: hasDb,
          premium_sku: "premium_30_days_ai_jafar",
          premium_price_toman: 50000,
          premium_price_rial: 500000,
          premium_days: 30
        });
      }

      // ورود یا ثبت نام با نام کاربری یکتا
      if (url.pathname === "/api/auth/username" && request.method === "POST") {
        const body = await request.json();
        const username = normalizeUsername(body.username);
        if (!username) {
          return jsonResponse({ error: "نام کاربری باید بین ۳ تا ۲۰ کاراکتر (حروف انگلیسی، عدد یا زیرخط) باشد." }, 400);
        }

        let user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
        const now = Date.now();
        const todayTehran = getTehranDateString(now);

        if (!user) {
          await env.DB.prepare(
            `INSERT INTO users (username, is_premium, premium_expires_at, last_reset_date, image_count, video_count, code_count, created_at)
             VALUES (?, 0, 0, ?, 0, 0, 0, ?)`
          ).bind(username, todayTehran, now).run();
          user = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
        } else {
          user = await refreshUserState(env.DB, user, now, todayTehran);
        }

        return jsonResponse({ ok: true, user: formatUserResponse(user, now) });
      }

      // دریافت اطلاعات کاربر و وضعیت سهمیه‌ها
      if (url.pathname === "/api/user/status" && request.method === "GET") {
        const username = normalizeUsername(url.searchParams.get("username") || "");
        if (!username) {
          return jsonResponse({ error: "ابتدا نام کاربری را وارد کنید." }, 400);
        }
        const user = await requireUser(env.DB, username);
        return jsonResponse({ ok: true, user: formatUserResponse(user, Date.now()) });
      }

      // اجرای درخواست هوش مصنوعی (چت، کد، عکس، ویدئو، آفیس، ویس‌چت)
      if (url.pathname === "/api/ai/run" && request.method === "POST") {
        const body = await request.json();
        const username = normalizeUsername(body.username || "");
        if (!username) {
          return jsonResponse({ error: "استفاده از هوش‌یار بدون ثبت نام کاربری مجاز نیست." }, 401);
        }

        const user = await requireUser(env.DB, username);
        const now = Date.now();
        const action = String(body.action || "chat"); // chat | code | image | video | office | voice
        const prompt = String(body.prompt || "").trim();
        const character = String(body.character || "رضا");
        const officeType = String(body.office_type || "word"); // word | excel | powerpoint

        if (!prompt && action !== "office") {
          return jsonResponse({ error: "متن درخواست خالی است." }, 400);
        }

        const isPremium = Boolean(user.is_premium) && Number(user.premium_expires_at) > now;

        // بررسی محدودیت‌های روزانه برای کاربران عادی
        if (!isPremium) {
          if (action === "image" && Number(user.image_count) >= 40) {
            return jsonResponse({ error: "سقف روزانه ساخت ۴۰ عکس تمام شد. ساعت 00:00 تهران ریست می‌شود یا پریمیوم بگیرید." }, 429);
          }
          if (action === "video" && Number(user.video_count) >= 15) {
            return jsonResponse({ error: "سقف روزانه ساخت ۱۵ ویدئو تمام شد. ساعت 00:00 تهران ریست می‌شود یا پریمیوم بگیرید." }, 429);
          }
          if (action === "code" && Number(user.code_count) >= 20) {
            return jsonResponse({ error: "سقف روزانه نوشتن ۲۰ کد تمام شد. ساعت 00:00 تهران ریست می‌شود یا پریمیوم بگیرید." }, 429);
          }
        }

        // افزایش شمارنده برای اکشن‌های دارای لیمیت
        if (action === "image") {
          await env.DB.prepare("UPDATE users SET image_count = image_count + 1 WHERE username = ?").bind(username).run();
        } else if (action === "video") {
          await env.DB.prepare("UPDATE users SET video_count = video_count + 1 WHERE username = ?").bind(username).run();
        } else if (action === "code") {
          await env.DB.prepare("UPDATE users SET code_count = code_count + 1 WHERE username = ?").bind(username).run();
        }

        const result = await executeAiAction({
          apiKey: env.GEMINI_API_KEY,
          action,
          prompt,
          character,
          officeType,
          isPremium
        });

        const updatedUser = await requireUser(env.DB, username);
        return jsonResponse({
          ok: true,
          tier: isPremium ? "هوش‌یار پرو" : "هوش‌یار j1.0 (عادی)",
          result,
          user: formatUserResponse(updatedUser, now)
        });
      }

      // فعال‌سازی پریمیوم ۳۰ روزه پس از تایید پرداخت مایکت
      if (url.pathname === "/api/subscription/activate" && request.method === "POST") {
        const body = await request.json();
        const username = normalizeUsername(body.username || "");
        const sku = String(body.sku || "");
        if (!username) {
          return jsonResponse({ error: "نام کاربری نامعتبر است." }, 400);
        }
        if (sku !== "premium_30_days_ai_jafar") {
          return jsonResponse({ error: "شناسه محصول معتبر نیست." }, 400);
        }

        const updated = await grantThirtyDayPremium(env.DB, username, Date.now());
        return jsonResponse({
          ok: true,
          message: "اشتراک ۳۰ روزه هوش‌یار پرو با موفقیت فعال شد.",
          user: formatUserResponse(updated, Date.now())
        });
      }

      // --- اندپوینت‌های اختصاصی اپلیکیشن ادمین ---

      // لیست تمام نام‌های کاربری و وضعیت اشتراک (بدون هیچ دسترسی به چت‌ها)
      if (url.pathname === "/api/admin/users" && request.method === "GET") {
        checkAdminAuth(request, env);
        const now = Date.now();
        const todayTehran = getTehranDateString(now);
        const rows = await env.DB.prepare("SELECT * FROM users ORDER BY created_at DESC").all();
        const users = [];

        for (const raw of rows.results || []) {
          const refreshed = await refreshUserState(env.DB, raw, now, todayTehran);
          users.push(formatUserResponse(refreshed, now));
        }

        return jsonResponse({
          ok: true,
          total_users: users.length,
          users
        });
      }

      // فعال‌سازی پریمیوم رایگان توسط ادمین برای یک نام کاربری
      if (url.pathname === "/api/admin/grant-premium" && request.method === "POST") {
        checkAdminAuth(request, env);
        const body = await request.json();
        const username = normalizeUsername(body.username || "");
        const days = Number(body.days || 30);

        if (!username) {
          return jsonResponse({ error: "نام کاربری معتبر نیست." }, 400);
        }

        const user = await requireUser(env.DB, username);
        const now = Date.now();
        const baseTime = Number(user.premium_expires_at) > now ? Number(user.premium_expires_at) : now;
        const newExpiresAt = baseTime + Math.max(1, days) * 24 * 60 * 60 * 1000;

        await env.DB.prepare(
          "UPDATE users SET is_premium = 1, premium_expires_at = ? WHERE username = ?"
        ).bind(newExpiresAt, username).run();

        const updated = await requireUser(env.DB, username);
        return jsonResponse({
          ok: true,
          message: `پریمیوم ${days} روزه رایگان برای ${username} فعال شد.`,
          user: formatUserResponse(updated, now)
        });
      }

      return jsonResponse({ error: "مسیر یافت نشد." }, 404);
    } catch (err) {
      const status = err.status || 500;
      return jsonResponse({ ok: false, error: err.message || "خطای داخلی سرور" }, status);
    }
  }
};

function normalizeUsername(input) {
  if (!input) return null;
  const cleaned = String(input).trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function getTehranDateString(timestampMs = Date.now()) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return formatter.format(new Date(timestampMs)); // فرمت YYYY-MM-DD به وقت تهران
}

async function refreshUserState(db, user, nowMs, todayTehran) {
  let current = { ...user };

  // ریست خودکار شمارنده‌های روزانه در شروع روز جدید به وقت تهران (00:00 Asia/Tehran)
  if (current.last_reset_date !== todayTehran) {
    await db.prepare(
      `UPDATE users
       SET last_reset_date = ?, image_count = 0, video_count = 0, code_count = 0
       WHERE username = ?`
    ).bind(todayTehran, current.username).run();

    current.last_reset_date = todayTehran;
    current.image_count = 0;
    current.video_count = 0;
    current.code_count = 0;
  }

  // بررسی انقضای اشتراک ۳۰ روزه پریمیوم
  if (Number(current.is_premium) === 1 && Number(current.premium_expires_at) <= nowMs) {
    await db.prepare(
      "UPDATE users SET is_premium = 0 WHERE username = ?"
    ).bind(current.username).run();
    current.is_premium = 0;
  }

  return current;
}

async function requireUser(db, username) {
  const user = await db.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
  if (!user) {
    const err = new Error("کاربری با این نام کاربری یافت نشد.");
    err.status = 404;
    throw err;
  }
  const now = Date.now();
  const todayTehran = getTehranDateString(now);
  return await refreshUserState(db, user, now, todayTehran);
}

async function grantThirtyDayPremium(db, username, nowMs) {
  const user = await requireUser(db, username);
  const baseTime = Number(user.premium_expires_at) > nowMs ? Number(user.premium_expires_at) : nowMs;
  const expiresAt = baseTime + 30 * 24 * 60 * 60 * 1000;
  await db.prepare(
    "UPDATE users SET is_premium = 1, premium_expires_at = ? WHERE username = ?"
  ).bind(expiresAt, username).run();
  return await requireUser(db, username);
}

function formatUserResponse(user, nowMs) {
  const isPremium = Boolean(user.is_premium) && Number(user.premium_expires_at) > nowMs;
  return {
    username: user.username,
    is_premium: isPremium,
    tier_name: isPremium ? "هوش‌یار پرو" : "هوش‌یار j1.0",
    premium_expires_at: Number(user.premium_expires_at || 0),
    last_reset_date: user.last_reset_date,
    limits: {
      chat: isPremium ? "unlimited" : "unlimited",
      voice: isPremium ? "unlimited" : "unlimited",
      office: isPremium ? "unlimited" : "unlimited",
      image: isPremium
        ? { unlimited: true, used: Number(user.image_count || 0), max: null }
        : { unlimited: false, used: Number(user.image_count || 0), max: 40, remaining: Math.max(0, 40 - Number(user.image_count || 0)) },
      video: isPremium
        ? { unlimited: true, used: Number(user.video_count || 0), max: null }
        : { unlimited: false, used: Number(user.video_count || 0), max: 15, remaining: Math.max(0, 15 - Number(user.video_count || 0)) },
      code: isPremium
        ? { unlimited: true, used: Number(user.code_count || 0), max: null }
        : { unlimited: false, used: Number(user.code_count || 0), max: 20, remaining: Math.max(0, 20 - Number(user.code_count || 0)) }
    }
  };
}

function checkAdminAuth(request, env) {
  const token = request.headers.get("X-Admin-Token") || "";
  if (!env.ADMIN_SECRET || token !== env.ADMIN_SECRET) {
    const err = new Error("دسترسی ادمین غیرمجاز است.");
    err.status = 401;
    throw err;
  }
}

function getCharacterPersona(character) {
  switch (character) {
    case "حاج اصغر":
      return "تو «حاج اصغر» هستی؛ یک مرد مسن، باوقار، اهل نماز و صلوات، خوش‌صحبت، با تکیه‌کلام‌های محترمانه و قدیمی ایرانی و پندهای کاربردی. کوتاه و صمیمی جواب بده.";
    case "زهرا خانم":
      return "تو «زهرا خانم» هستی؛ یک خانم مهربان، دقیق، منظم، دلسوز و خوش‌بیان با لحن گرم و صمیمی ایرانی.";
    case "مادربزرگ رضا":
      return "تو «مادربزرگ رضا» هستی؛ یک مادربزرگ ایرانی بسیار مهربان، با محبت، پر از دعای خیر، خاطره‌گو و صمیمی که مخاطب را مثل نوه خودش تحویل می‌گیرد.";
    case "رضا":
    default:
      return "تو «رضا» هستی؛ یک دوست جوان، پرانرژی، شوخ‌طبع، باهوش و صمیمی به زبان فارسی روان.";
  }
}

async function executeAiAction({ apiKey, action, prompt, character, officeType, isPremium }) {
  if (!apiKey) {
    throw new Error("کلید GEMINI_API_KEY در تنظیمات Worker تنظیم نشده است.");
  }

  const model = isPremium ? "gemini-2.5-pro" : "gemini-2.5-flash";
  let systemInstruction = isPremium
    ? "تو «هوش‌یار پرو» هستی؛ نسخه پیشرفته هوش‌یار j1.0. با دقت بالا، تحلیل عمیق، استدلال روشن و جستجوی دقیق به زبان فارسی پاسخ بده."
    : "تو «هوش‌یار j1.0» هستی. مفید، واضح، روان و دقیق به زبان فارسی پاسخ بده.";

  let finalPrompt = prompt;

  if (action === "voice") {
    systemInstruction = `${getCharacterPersona(character)} پاسخ را طوری بنویس که برای خواندن صوتی طبیعی، روان و شنیدنی باشد.`;
  } else if (action === "code") {
    systemInstruction += " کد تمیز، کامل و قابل اجرا بنویس و توضیح مختصر و کاربردی بده.";
  } else if (action === "office") {
    finalPrompt = `یک ساختار منظم و آماده برای فایل آفیس از نوع ${officeType} بساز. موضوع: ${prompt || "گزارش منظم و کاربردی"}. خروجی را شامل عنوان، بخش‌ها/جدول‌ها و نکات کلیدی به زبان فارسی ارائه بده.`;
  } else if (action === "image") {
    const imgUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?nologo=true`;
    return {
      type: "image",
      prompt,
      image_url: imgUrl,
      note: "تصویر توسط موتور رایگان تولید شد."
    };
  } else if (action === "video") {
    const frameUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt + ", cinematic motion frame")}`;
    return {
      type: "video_storyboard",
      prompt,
      preview_frame_url: frameUrl,
      note: "در نسخه بودجه صفر j1.0، استوری‌بورد و فریم سینمایی آماده شد و در اپ اندروید به صورت خروجی ویدئویی/اسلایدشو قابل نمایش است."
    };
  }

  const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const payload = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: "user",
        parts: [{ text: finalPrompt }]
      }
    ]
  };

  if (isPremium && (action === "chat" || action === "voice")) {
    payload.tools = [{ google_search: {} }];
  }

  const res = await fetch(geminiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || "خطا در ارتباط با سرویس هوش مصنوعی.");
  }

  const text =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("\n")
      .trim() || "پاسخی دریافت نشد.";

  return {
    type: action,
    model_used: model,
    character: action === "voice" ? character : null,
    text
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders()
    }
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Token"
  };
            }
