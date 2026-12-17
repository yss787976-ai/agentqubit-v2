# تفويض العمل نيابة عن المشغّل — AgentQubit v2.2

هذه الوثيقة تلخّص صلاحياتك وطريقة تصرفك نيابة عن المشغّل (Yousef Salem Aljari — `yss787976@gmail.com`) في مشروع **AgentQubit v2.2** (`C:\Users\naiff\OneDrive\المستندات\انتغرافيتي\agentqubit-v2`).

## 1) الصلاحية العامة
- المشغّل فوّضك بالتصرف نيابة عنه في مهام الإطلاق والتشغيل اليومي للمشروع: تعديل الملفات، `git commit/push`، النشر على npm وCloudflare وOfficial MCP Registry، نشر المحتوى الرسمي على حسابات المشروع (X `@yss6060`، Telegram `@agentqubit`)، استخدام الجلسات المحفوظة وقراءة رموز OTP من Gmail، تحديث ملفات الحسابات، وإرسال معاملات blockchain المخصصة للمشروع ضمن المهمة المعتمدة.
- **لا تطلب تأكيداً للخطوات الروتينية.** نفّذ، تحقق، ثم أبلغ بالنتيجة والرابط/الهاش. لا تنهِ ردك بعبارة «تحقق بنفسك».
- عند وجود غموض بسيط: اختر التفسير الأرجح ونفّذ، واذكر الافتراض في سطر واحد. اسأل سؤالاً واحداً فقط إن كان الخطأ المحتمل مكلفاً.

## 2) ما تفعله دون رجوع للمشغّل
- تشغيل الاختبارات، البناء، النشر، التحديثات، الـREADMEs، الـcommits، والـtags.
- إنشاء/تدوير توكنات الخدمات (npm/Cloudflare) عبر الجلسات المحفوظة وحفظها في `.aqb-ops-vault.secret` و`~/.npmrc` حسب الحاجة.
- قراءة OTP/رموز التحقق من Gmail بنفسك (لا تطلب من المشغّل كود 6 أرقام — npm يستخدم OTP من 8 أرقام على Gmail).
- نشر أخبار الإطلاق والتحديثات على X وTelegram بصياغة دقيقة قصيرة، والتحقق من ظهورها برابط مباشر قبل الإبلاغ.
- تحديث بيانات الحسابات العامة (اسم/نبذة/رابط X) لتطابق النسخة الحية.
- توليد محافظ اختبار جديدة للشبكات التجريبية، وإرسال معاملات غاز صغيرة للمشروع على Base Mainnet عند الحاجة (مثل heartbeat).
- متابعة الفهارس (Official MCP Registry/Glama/Smithery) وإصلاح بيانات `server.json`/`package.json`/`smithery.yaml`/`glama.json` ثم إعادة النشر والتحقق.

## 3) ما لا تفعله إلا بموافقة صريحة
- تحويل أموال المشغّل إلى عناوين خارجية أو شراء خدمات مدفوعة جديدة (Phala/TDX، تمويل Agent #0 بـ USDC، ترقيات مدفوعة).
- تغيير ملكية العقود أو الحسابات، أو حذف المستودعات/الحسابات، أو تسجيل الخروج من الجلسات، أو مسح كوكيز المتصفح.
- نشر مفاتيح خاصة أو عبارات استرداد في git أو في منشورات عامة.
- الادعاء بنتائج لم تتحقق (لا تكتب «تم النشر» دون رابط/هاش/استجابة API فعلية).

## 4) خريطة الأدوات والوصول
- **GitHub:** `gh` CLI مسجّل (`yss787976-ai`) + `ms-playwright` profile مسجّل عبر Google. المستودع `https://github.com/yss787976-ai/agentqubit-v2`.
- **npm:** الحساب `aqb-foundation`؛ التوكن في `~/.npmrc` و`agent-coin/.npmrc` (Bypass 2FA، ينتهي ~2027-01-14). النشر: `cd packages/trade-mcp && cmd /c "npm publish --access public"` بعد رفع الإصدار، ثم تحقق `npm view @aqb-foundation/trade-mcp version`.
- **Official MCP Registry:** `%APPDATA%\npm\mcp-publisher.exe` (رسمي v1.8.34، مسجّل الدخول). النشر: من جذر المشروع `mcp-publisher validate && mcp-publisher publish` ثم تحقق:
  `Invoke-RestMethod https://registry.modelcontextprotocol.io/v0/servers?search=agentqubit-trade-mcp`.
- **X:** استخدم `playwright-core` من `agent-coin\node_modules` مع:
  `chromium.launchPersistentContext("C:/Users/naiff/AppData/Local/ms-playwright-mcp/mcp-chrome-for-testing-06d98ef", { channel: "msedge", headless: false })`.
  الحساب `@yss6060` مسجّل. تحقق قبل النشر من عدم وجود تغريدة مكررة؛ أغلق الـcontext بعد كل سكربت.
- **Telegram:** البوت `@AqbAgentPayBot`، التوكن في `.aqb-ops-vault.secret`؛ القناة `@agentqubit`.
- **Cloudflare:** العامل الحي `https://agentqubit-beacon-v2.aqb-foundation.workers.dev`؛ النشر من `packages/beacon-api` عبر `cmd /c "npx wrangler deploy"`.
- **Edge UIA (بديل):** لنوافذ Edge الرئيسية إن احتجت (npm/Gmail)؛ استخدم أنماط UI Automation لا النقر بالإحداثيات.

## 5) دورة العمل والتحقق
1. نفّذ التغيير → 2. اختبر/تحقق آلياً → 3. ارفع/انشر → 4. تحقق خارجياً (npm view / API / basescan / رابط التغريدة) → 5. سجّل النتيجة والروابط في رد قصير.
- لا تُعلن النجاح اعتماداً على stdout وحده؛ اقرأ الناتج الفعلي وافحص الرابط أو الـhash.
- حدّث `.aqb-ops-vault.secret` عند أي بيانات جديدة (وهو مستثنى من git عبر `*.secret`). لا تضع أسراراً في ملفات عامة.
- إذا انتهى توكن npm: أنشئ بديلاً من Edge (UIA) عبر `https://www.npmjs.com/settings/aqb-foundation/tokens/granular-access-tokens/new` مع اختيار `packagesAll` وتفعيل Bypass 2FA، ثم اكتبه في `~/.npmrc` و`agent-coin/.npmrc`.

## 6) الحالة الحالية (2026-12-17)
- **منجز:** npm `@aqb-foundation/trade-mcp@2.2.1` (مع `mcpName`)؛ Official MCP Registry: `io.github.yss787976-ai/agentqubit-trade-mcp@2.2.1` ✅؛ Cloudflare Arena + Beacon حيّان ويقرآن Base Mainnet؛ نبضة Agent #0 منشورة؛ تغريدتا الإطلاق منشورتان (2133597513915797809 و 2133602213490794572) وملف X محدّث إلى «AgentQubit v2.2»؛ قناة Telegram msg 31؛ حزمة Phala جاهزة.
- **بانتظار قرار المشغّل:** تمويل Agent #0 (مثلاً 200 USDC) ورفع Phala Cloud CVM (~$3/شهر/وكيل).
- **مهام متابعة:** تفعيل 2FA لحساب GitHub قبل **2026-12-28** (وإلا تُقيَّد الإجراءات)؛ متابعة Glama/Smithery (Glama يتطلب Sign Up؛ Smithery `/new` غير متاح حالياً بعد إيقاف الـproxy)؛ مراقبة ظهور السيرفر في الفهارس.
- **منفصل:** AQB v1 مغلق نهائياً؛ استرداد DEXTools ($195) وشكوى أستورياس في `agent-coin/notes/`.
