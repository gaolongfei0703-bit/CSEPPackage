// Personal-development policy: transform only the copy bound for the upstream model.
import { createHmac, randomBytes } from 'node:crypto';
import { privacyKinds as kinds, type Kind, PrivacyProjectionCache, type ProjectionPlan } from './gateway-privacy-cache';
import { isIP } from 'node:net';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { columnSampleKey, databaseTsvCells, delimitedPrivacyFields, hasDatabaseTsvHeading, privacyHeaders, privacyRecordView, type PrivacyFieldLookup, type PrivacyFieldSpan } from '../../domain/privacy-fields';
import { fileExtension, isSpreadsheetFormat } from '../../../src/shared/document-formats';
const coreKinds = ['bank', 'identity', 'phone', 'address'] as const;
type ExtraKind = Exclude<Kind, (typeof coreKinds)[number]>;
export type PrivacyTaskScope = {
  enterpriseId: string;
  userId: string;
  memberId: string;
  loginId: string;
  employeeId: string;
  subscriptionId: string;
  taskRef: string;
};
// No task registry or historical raw-value lookup. Recompute aliases from the authorized request only.
let processKey: Buffer | undefined;
let keyMode: 'task_process' | 'task_persistent' = 'task_process';
// Provision once per personal installation, outside both repositories and the purge/export directory.
// An unreadable or insecure key is never overwritten. No synchronous filesystem work after initialization.
function loadKey(): Buffer {
  const directory = process.env.SEP_DEV_CSEP_PRIVACY_KEY_DIR;
  if (
    process.platform === 'win32' ||
    process.env.NODE_ENV !== 'development' ||
    process.env.SEP_DEV_COMPUTE_BYPASS !== 'true' ||
    !directory ||
    !isAbsolute(directory)
  )
    return randomBytes(32);
  try {
    const parent = lstatSync(directory);
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      parent.uid !== process.getuid?.() ||
      (parent.mode & 0o077) !== 0 ||
      realpathSync(directory) !== resolve(directory)
    )
      return randomBytes(32);
    const file = join(directory, '.gateway-alias-key-v2');
    try {
      writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== parent.uid ||
        stat.size !== 32 ||
        (stat.mode & 0o077) !== 0
      )
        return randomBytes(32);
      const key = Buffer.alloc(32);
      if (readSync(fd, key, 0, key.length, 0) !== key.length) return randomBytes(32);
      keyMode = 'task_persistent';
      return key;
    } finally {
      closeSync(fd);
    }
  } catch {
    keyMode = 'task_process';
    return randomBytes(32);
  }
}
function deriveKey(scope?: PrivacyTaskScope) {
  const fields = scope && [
    scope.enterpriseId,
    scope.userId,
    scope.memberId,
    scope.loginId,
    scope.subscriptionId,
    scope.employeeId,
  ];
  if (
    !scope ||
    !fields ||
    fields.some((x) => typeof x !== 'string' || !x.trim() || x.length > 256) ||
    !/^[a-f0-9]{64}$/.test(scope.taskRef)
  ) {
    return { key: randomBytes(32), mode: 'request' as const };
  }
  processKey ??= loadKey();
  return {
    key: createHmac('sha256', processKey)
      .update(JSON.stringify(['sep-task-v2', ...fields, scope.taskRef]))
      .digest(),
    mode: keyMode as 'task_process' | 'task_persistent',
  };
}
const kindPattern = kinds.join('|');
const normalizedToken = new RegExp(String.raw`^\[\[sep_(${kindPattern})_([a-f0-9]{16})_([a-f0-9]{12})\]\]$`, 'i');
export const tokenPattern = new RegExp(String.raw`\[\[SEP_(${kindPattern.toUpperCase()})_[a-f0-9]{16}_[a-f0-9]{12}\]\]`, 'g');
const candidatePattern = /[\[［]{2}[^\[\]［］\r\n]{1,92}[\]］]{2}/gu;
function normalizedAlias(value: string) {
  return value
    .replace(/[Ａ-Ｚａ-ｚ０-９［］＿]/g, (c) => c.normalize('NFKC'))
    .replace(/\\_/g, '_')
    .replace(/[ \t\u00a0\u3000]/g, '')
    .replace(
      normalizedToken,
      (_, kind: string, entity: string, variant: string) =>
        `[[SEP_${kind.toUpperCase()}_${entity.toLowerCase()}_${variant.toLowerCase()}]]`,
    );
}
function entityValue(kind: Kind, raw: string) {
  if (kind !== 'phone' && kind !== 'bank' && kind !== 'identity') return raw;
  const compact = fold(raw)
    .replace(/[ \t.-]/g, '')
    .toUpperCase();
  return kind === 'phone' ? compact.replace(/^(?:\+?86|0086)(?=1[3-9]\d{9}$)/, '') : compact;
}
const numericLiteral = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?/y;

// Preserve numeric lexemes when re-encoding JSON, including embedded tool payloads.
// Never look for numbers inside quoted strings. The random sentinels exist only during this parse.
function parsePreservingNumbers(source: string, nonce: string) {
  const prefix = `__sep_num_${nonce}_`;
  const literals = new Map<string, string>();
  let encoded = '',
    cursor = 0;
  if (/\d{16}|\d[eE][+-]?\d|\.\d/.test(source)) {
    for (let i = 0; i < source.length; i++) {
      if (source[i] === '"') {
        while (++i < source.length && source[i] !== '"') if (source[i] === '\\') i++;
        continue;
      }
      if (source[i] !== '-' && (source[i] < '0' || source[i] > '9')) continue;
      numericLiteral.lastIndex = i;
      const hit = numericLiteral.exec(source);
      if (!hit) continue;
      const raw = hit[0];
      if (raw.length >= 16 || /[.Ee]/.test(raw)) {
        const marker = prefix + literals.size;
        literals.set(marker, raw);
        encoded += source.slice(cursor, i) + JSON.stringify(marker);
        cursor = i + raw.length;
      }
      i += raw.length - 1;
    }
  }
  const parsed: unknown = JSON.parse(cursor ? encoded + source.slice(cursor) : source);
  return {
    parsed,
    literals,
    encode(value: unknown) {
      const json = JSON.stringify(value);
      return literals.size
        ? json.replace(new RegExp(`"(${prefix}\\d+)"`, 'g'), (all, k) => literals.get(k) ?? all)
        : json;
    },
  };
}
const totals = () => Object.fromEntries(kinds.map(kind => [kind, 0])) as Record<Kind, number>;
const extraFields: Record<ExtraKind, RegExp> = {
  email: /^(?:email(?:address)?|(?:personal|contact|customer|recipient)email(?:address)?|邮箱|电子邮箱|邮箱地址|电子邮件地址|(?:个人|联系|客户|收件人)邮箱)$/u,
  account: /^(?:personalaccount|useraccount|loginaccount|loginname|loginusername|个人账号|个人账户|登录账号|登录用户名|用户账号)$/u,
  ip_address: /^(?:(?:personal|client|userdevice|personaldevice)ip(?:address)?|个人ip(?:地址)?|客户端ip(?:地址)?|个人设备ip(?:地址)?|用户设备ip(?:地址)?)$/u,
  url: /^(?:private(?:url|link)|personal(?:profile)?(?:url|link)|privateshare(?:url|link)|私人链接|个人链接|私密链接|私人分享链接|个人资料链接)$/u,
  credential: /^(?:password|passcode|loginpassword|apisecret|apikey|accesstoken|refreshtoken|privatekey|密码|登录密码|口令|访问令牌|刷新令牌|接口密钥|api密钥|私钥)$/u,
  private_date: /^(?:birthdate|dateofbirth|birthday|personalappointmenttime|出生日期|出生时间|生日|本人预约时间|个人预约时间)$/u,
  person: /^(?:fullname|(?:real|personal|customer|contact|recipient|consignee)name|姓名|真实姓名|本人姓名|客户姓名|联系人姓名|收件人姓名|收货人姓名)$/u,
};
const extraKinds = Object.keys(extraFields) as ExtraKind[];
function extraKind(kind: Kind): kind is ExtraKind { return Object.hasOwn(extraFields, kind); }
const emailValue = String.raw`[A-Za-z0-9.!#$%&'*+/=?^_\x60{|}~-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+`;
const dateValue = String.raw`\d{4}(?:-\d{1,2}-\d{1,2}|/\d{1,2}/\d{1,2}|年\d{1,2}月\d{1,2}日)(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?`;
const extraValues: Record<ExtraKind, string> = {
  email: emailValue,
  account: String.raw`[A-Za-z0-9][A-Za-z0-9_.@-]{2,63}`,
  ip_address: String.raw`[A-Fa-f0-9:.]{2,45}`,
  url: String.raw`https?://[^\s<>"'\[\]{}，。；！？、）】]+`,
  credential: String.raw`[^\s<>"'\[\]{}，。；！？、,;）】]{4,256}`,
  private_date: dateValue,
  person: String.raw`(?:[\p{Script=Han}]{2,6}|[A-Za-z][A-Za-z'-]{1,25}(?: [A-Za-z][A-Za-z'-]{1,25}){0,3})`,
};
const extraLabels: Record<ExtraKind, string> = {
  email: String.raw`(?:电子邮箱|邮箱(?:地址)?|电子邮件地址|(?:personal|contact|customer|recipient)[ _-]?email|e[ -]?mail(?:[ _-]?address)?)`,
  account: String.raw`(?:个人账号|个人账户|登录账号|登录用户名|用户账号|(?:personal|user|login)[ _-]?account|login[ _-]?(?:user)?name)`,
  ip_address: String.raw`(?:(?:个人|客户端|个人设备|用户设备)(?:的)?[ \t]*IP(?:地址)?|(?:personal|client|user[ _-]?device)[ _-]?IP(?:[ _-]?address)?)`,
  url: String.raw`(?:私人(?:分享)?链接|私密链接|个人(?:资料)?链接|(?:private|personal(?:[ _-]?profile)?)[ _-]?(?:URL|link))`,
  credential: String.raw`(?:登录密码|密码|口令|访问令牌|刷新令牌|接口密钥|API[ _-]?密钥|私钥|(?:login[ _-]?)?password|passcode|API[ _-]?(?:key|secret)|(?:access|refresh)[ _-]?token|private[ _-]?key)`,
  private_date: String.raw`(?:出生日期|出生时间|生日|(?:本人|个人)预约时间|birth[ _-]?date|date[ _-]?of[ _-]?birth|birthday|personal[ _-]?appointment[ _-]?time)`,
  person: String.raw`(?:真实姓名|(?:本人|客户|联系人|收件人|收货人)?姓名|full[ _-]?name|(?:real|personal|customer|contact|recipient)[ _-]?name)`,
};
const semanticJoin = String.raw`(?:["']?[ \t]*[:=][ \t]*["']?|[ \t]*(?:登记为|填写为|为|是)[ \t]*["']?)`;
const excludedExtraContext = /(?:不是|并非|而非|疑似|可能是|(?:示例|占位|模板|公开|公司|门店|仓库|服务器|系统|项目|订单|商品|业务|日志)(?:的)?|[\w-]+[.:])\s*$/iu;
const extraContinuation = /^(?:[ \t]+[A-Za-z\d]|[ \t，,]*(?:项目名|店名|订单号|业务编号|示例值))/u;
const insideUrl = /https?:\/\/[^\s<>"'，。；！？、]*$/iu;
const repeatedExtras = ['url', 'email', 'ip_address'] as const;
const repeatIp = String.raw`(?:\d{1,3}(?:\.\d{1,3}){3}|(?:[A-Fa-f0-9]{1,4}:|::)[A-Fa-f0-9:.]{0,44})`;
const repeatPatterns = repeatedExtras.map(kind => ({ kind, pattern: new RegExp(
  String.raw`(?<![\w@.])(?:${kind === 'ip_address' ? repeatIp : extraValues[kind]})(?<![.,;!?])(?![\w@-]|\.[\w])`, 'giu'),
}));
const extraExact = Object.fromEntries(extraKinds.map(kind => [kind, new RegExp(`^(?:${extraValues[kind]})$`, 'iu')])) as Record<ExtraKind, RegExp>;
const extraProse = (['url', 'credential', ...extraKinds.filter(k => k !== 'url' && k !== 'credential')] as ExtraKind[]).map(kind => ({ kind, pattern: new RegExp(
  String.raw`((?<![\w-])${extraLabels[kind]}${kind === 'email' ? `(?:${semanticJoin}|[ \t]+)` : semanticJoin})(${extraValues[kind]}${kind === 'url' || kind === 'ip_address' ? '(?<![.,;!?])' : ''})(?=$|[\s"'，。；！？、；;,）)】\]}]|\.(?:$|\s))`, 'giu'),
  lead: new RegExp(String.raw`${extraLabels[kind]}${semanticJoin}$`, 'iu'),
}));
function validExtra(kind: ExtraKind, value: string) {
  if (value.length > 512 || /^(?:redacted|masked|placeholder|changeme|undefined|null|none|xxx+|your[-_]\S+)$/i.test(value) || !extraExact[kind].test(value)) return false;
  if (kind === 'ip_address') return isIP(value) !== 0;
  if (kind === 'url') {
    if (/[`\\]|[.,;:!?]$/.test(value)) return false;
    try { return !!new URL(value).hostname; } catch { return false; }
  }
  if (kind === 'email') {
    const [local, domain] = value.split('@');
    return !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') && domain.split('.').every(part => !part.startsWith('-') && !part.endsWith('-'));
  }
  if (kind === 'private_date') {
    const parts = value.match(/\d+/g)!.map(Number), [year, month, day, hour = 0, minute = 0, second = 0] = parts;
    if (year < 1000 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
    return day > 0 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
  }
  return true;
}
// Transport credential fields are always masked in the model-facing copy. They are still
// restored at the local tool boundary when a tool call is authorized.
const transportCredentialField = /^(?:cookies?|setcookie|(?:session|auth|request|response|login)cookie|cookieheader|cookievalue|authorization|proxyauthorization|xapikey|xauthtoken|xcsrftoken|xxsrftoken|(?:csrf|xsrf|session|auth|bearer|id|client|service|bot)token|clientsecret|secretaccesskey|(?:ssh|tls)privatekey|sessionid)$/u;
const credentialHeaderName = /^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;
const cookieContainer = /^(?:cookies?|setcookie|(?:session|auth|request|response|login)cookie)$/u;
const headerContainer = /^(?:(?:request|response)?headers)$/u;
const credentialPlaceholder = /^(?:\[\[SEP_[A-Z_]+_[a-f0-9]{16}_[a-f0-9]{12}\]\]|\[凭证已隐藏\]|redacted|masked|placeholder|changeme|undefined|null|none|xxx+|your[-_]\S+|\$\{[^}]*\}|\{\{.*\}\})$/iu;
function credentialSpans(text: string): SmartSpan[] {
  const spans: SmartSpan[] = [];
  const add = (start: number, raw: string) => {
    const value = raw.trim();
    if (value && !credentialPlaceholder.test(value)) {
      const at = start + raw.indexOf(value);
      spans.push([at, at + value.length, 'credential']);
    }
  };
  // A cookie header value can contain multiple pairs, plus Set-Cookie attributes.
  // Protect the full value, not only the first pair before a semicolon.
  const headers = /((?<![\w./-])(?:set[-_ ]?cookie|(?:session[-_ ]?)?cookie(?:头|值)?s?|(?:proxy[-_ ]?)?authorization|x[-_ ](?:api[-_ ]key|auth[-_ ]token|csrf[-_ ]token|xsrf[-_ ]token))["']?[ \t]*(?:[:=]|为|是)[ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\r\n，。；！？、`]+))/giu;
  for (const m of text.matchAll(headers)) {
    const raw = m[2] ?? m[3] ?? m[4];
    // Keep the enclosing quote of a copied HTTP header, or an adjacent labelled business clause.
    const quote = text[m.index! - 1];
    const quotedEnd = m[4] !== undefined && (quote === "'" || quote === '"') ? raw.indexOf(quote) : -1;
    const value = m[4] === undefined ? raw : (quotedEnd < 0 ? raw : raw.slice(0, quotedEnd))
      .replace(/[ \t]*[;,][ \t]*(?=(?:订单号|订单编号|金额|手机号|order[ _-]?(?:id|number)|amount)\s*[:=]).*$/iu, '');
    if (/cookie/i.test(m[1]) && !/^[^\s=;,]+\s*=/u.test(value.trim()) && !/^\S+$/u.test(value.trim())) continue;
    if (/authorization/i.test(m[1]) && /^(?:bearer|basic|digest|negotiate)\s*$/i.test(value.trim())) continue;
    add(m.index! + m[1].length + (m[4] === undefined ? 1 : 0), value);
  }
  const assigned = new RegExp(String.raw`((?<![\w./-])(?:${extraLabels.credential}|(?:client|api)[ _-]?secret|(?:id|session|auth|bearer|service|bot|csrf|xsrf)[ _-]?token|secret[ _-]?access[ _-]?key|(?:登录|会话|认证)令牌|客户端密钥)["']?[ \t]*(?:[:=]|为|是)[ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s<>"'\[\]{}，。；！？、,;）】\x60]+))`, 'giu');
  for (const m of text.matchAll(assigned)) {
    const raw = m[2] ?? m[3] ?? m[4];
    if (/(?:不是|并非|而非|疑似|可能是|示例|占位|模板)(?:的)?\s*$/u.test(text.slice(Math.max(0, m.index! - 16), m.index))) continue;
    if (m[4] !== undefined && /^[ \t]+(?:[a-z\d]|项目名|店名|订单号|业务编号|示例值)/iu.test(text.slice(m.index! + m[0].length))) continue;
    if (raw.length >= 4 || m[4] === undefined) add(m.index! + m[1].length + (m[4] === undefined ? 1 : 0), raw);
  }
  for (const m of text.matchAll(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu)) add(m.index!, m[0]);
  return spans;
}
// Explicit semantic stems. No generic ID/card/account suffix or value-shape-only replacement.
const exactFields: Record<Kind, RegExp> = {
  ...extraFields,
  bank: /^(?:(?:personal|individual|payee|beneficiary|recipient|payout|settlement)?bank(?:card|account)(?:no|number)?|(?:credit|debit)card(?:no|number)|(?:personal|individual)(?:payee|payout|beneficiary|settlement)account(?:no|number)?|payeeaccountnumber|beneficiaryaccount(?:number)?|financialaccountnumber|(?:个人|本人|收款|工资|结算|个人收款)?(?:银行卡(?:号|号码)?|银行账[户号](?:号|号码)?)|个人收款(?:账号|账户)|(?:交易对手|对手方|对方|付款方|收款方|付款人|收款人|汇款人|汇款方|收款|付款|汇款|入账|出账)(?:银行)?(?:账号|账户号|帐号)|(?:counterparty|payer|payee|beneficiary|remitter)account(?:no|number))$/u,
  identity: /^(?:(?:personal|resident|customer|employee|holder)?(?:idcard|identitycard|nationalid)(?:no|number)?|personalidnumber|(?:中华人民共和国|居民|个人|本人|客户|员工)?身份证(?:号|号码)?)$/u,
  phone: /^(?:(?:customer|receiver|recipient|contact|personal|employee|consignee|sender|resident)?(?:mobile(?:phone|no|number|phonenumber)?|cellphone|phone(?:no|number)?)|(?:客户|员工|个人|本人|收件人|收货人|收货|联系人|住户)?(?:手机号(?:码)?|手机|移动电话)|联系电话|联系手机)$/u,
  address: /^(?:address(?:line[12])?|(?:(?:private|personal|resident)(?:home|rental)?|shipping|delivery|residential|residence|home|detailed|recipient|consignee)address|(?:个人|私人|本人|家庭|现居|常住|居住|住宅|租住)?住址|居住地址|家庭地址|住宅地址|详细地址|收件(?:详细)?地址|收货(?:详细)?地址)$/u,
};
const genericAddressField = /^(?:address(?:line[12])?|detailedaddress|地址|详细地址)$/u;
// `account` also ends in `count`. An unknown account is not a counter or proof of a bank account.
const keep =
  /^(?:id|.*(?:id|no|number)|.*(?:ref|key|code)|.*(?:amount|fen|price|qty|quantity|total|(?<!ac)count|status|currency|cents)|model|type|role|name|filename|sku|.*url|image|audio|filedata|inputaudio|encryptedcontent|signature|province|city|district|省|省份|市|城市|区县|金额|实付|退款金额|数量|单价|订单号|订单编号|流水号)$/u;
const labelJoin = String.raw`(?:["']?[ \t]*[:=][ \t]*["']?|[ \t]*(?:号码为|登记为|录入为|填写为|为|是)[ \t]*["']?|[ \t]+)`;
const numberEnd = String.raw`(?![\dA-Za-z]|[ \t.-]+\d|[ \t]*(?:万元|亿元|元|分(?:钱|人民币)|件|单))`;
const bankLabel = new RegExp(String.raw`((?:银行卡(?:号|号码)?|银行账[户号](?:号|号码)?|个人收款(?:账户|账号)|\b(?:bank[ _-]?(?:account|card)|(?:credit|debit)[ _-]?card)(?:[ _-]?(?:number|no))?)${labelJoin})(\d(?:[ \t.-]?\d){7,33})${numberEnd}`, 'giu');
const explicitIdentity = new RegExp(String.raw`((?:身份证(?:号|号码)?|\b(?:national[ _-]?id|id[ _-]?card|identity[ _-]?card)(?:[ _-]?(?:no|number))?)${labelJoin})(\d(?:[ \t-]?\d){16}[ \t-]?[\dXx])${numberEnd}`, 'giu');
const addressPart =
  /^(?:street|streetname|road|roadname|lane|neighborhood|community|village|housenumber|building|buildingnumber|unit|floor|room|roomnumber|街道|道路|路名|门牌|门牌号|小区|社区|村|楼栋|栋号|单元|楼层|房间|房号)$/u;
const idNumber = /(?<![0-9A-Za-z])\d{17}[0-9Xx](?![0-9A-Za-z])/g;
const labeledMobile = new RegExp(String.raw`((?:手机号(?:码|字段)?|联系电话|移动电话|联系号码|(?:请)?(?:拨打|致电|电联|回拨)|\b(?:phone|mobile|telephone|customerMobileNumber|receiverPhone|contactPhone))${labelJoin})(?:(?:\+?86|0086)[ \t-]?)?1[3-9]\d[ \t-]?\d{4}[ \t-]?\d{4}${numberEnd}`, 'giu');
// A bare "number" is ambiguous. Require a person and a contact handoff, not only an 11-digit shape.
const leftContactNumber = new RegExp(String.raw`((?:他|她|你|我|对方|客户|联系人|收件人|收货人|用户|本人|住户)(?:[ \t]*(?:之前|刚刚|上次))?[ \t]*(?:预留|留下|留)(?:的)?号(?:码)?${labelJoin})(?:(?:\+?86|0086)[ \t-]?)?1[3-9]\d[ \t-]?\d{4}[ \t-]?\d{4}${numberEnd}`, 'giu');
const mobile =
  /(?<![\dA-Za-z.])(?:(?:\+?86|0086)[ \t-]?)?1[3-9]\d[ \t-]?\d{4}[ \t-]?\d{4}(?![\dA-Za-z]|\.\d|\s*(?:元|万元|亿元|分(?:钱|人民币)))/g;
const numberOnly = /^(?:\+?\d)[\d \t-]*[\dXx]$/;
// Match the observer's shape envelope for review only; shape does not prove personal use.
const numericCandidate = /(?<![\dA-Za-z.+-])\+?\d(?:[ \t.-]?\d){6,32}[ \t.-]?[\dXx](?![\dA-Za-z]|[ \t.-]+\d)/g;
const broadBankCandidate = /(?<![\dA-Za-z])\d(?:[ -]?\d){14,23}(?![\dA-Za-z]|[ -]+\d)/g;
const businessContext =
  /(?:订单(?:号|编号)?|交易(?:流水)?|流水(?:号)?|单号|编号|金额|实付|退款额|销售额|合计|¥|￥|\b(?:order|ref|reference|amount|total|transaction)(?:[ _-]?(?:id|no|number))?)[ \t:：=#]*$/iu;
const admin = String.raw`(?:[\p{Script=Han}]{2,12}?(?:省|自治区|特别行政区)|(?:北京|天津|上海|重庆)市)`;
const area = String.raw`(?:[\p{Script=Han}]{2,10}?市)(?!(?:中心|场|区街))`;
const district = String.raw`(?:(?:[\p{Script=Han}]{1,8}?(?:区|县|旗))(?!街道))`;
const gap = String.raw`[ \t　、，,]*`;
const prefix = String.raw`(?:${admin}${gap})?(?:${area}${gap})?(?:${district}${gap})?`;
const MAX_TEXT_LENGTH = 128 * 1024;
const street = String.raw`(?:[\p{Script=Han}A-Za-z0-9]{1,18}?(?:街道|大道|公路|路|街|巷|弄|小区|家园|公寓|花园|社区|村))`;
const building = String.raw`(?:[ \t]*[0-9一二三四五六七八九十百零甲乙A-Za-z-]{1,12}[ \t]*(?:号院|号楼|单元|栋|幢|座|房间|室|层|号))`;
const residential = String.raw`[\p{Script=Han}A-Za-z0-9]{1,12}?(?:小区|家园|公寓|花园|社区)`;
const addressContinuation = String.raw`(?:[，,、][ \t]*(?:${building})+){0,5}`;
// After the first street, consume only further street/building words, not the next business clause.
const nextStreet = new RegExp(
  String.raw`^[ \t，,、]{0,5}${street}(?:${building})*(?:${residential}(?:${building})*)?${addressContinuation}`,
  'u',
);
function addressEnd(view: string, end: number) {
  for (let n = 0; n < 4; n++) {
    const suffix = view.slice(end, end + 160);
    if (
      /^[ \t，,、]*(?:订单|门店|金额|实付|销售|退款|统计|比较|商品|物流|电话|手机号|请|今天|备注|收件人|联系人)/.test(
        suffix,
      )
    )
      break;
    const next = nextStreet.exec(suffix);
    if (!next) break;
    end += next[0].length;
  }
  return end;
}
const addressDetail = String.raw`(?:${street}(?:${building})*(?:${residential}(?:${building})*)?|${building}+)${addressContinuation}`;
const labeledAddress = new RegExp(
  String.raw`((?:(?:居住地址|家庭地址|详细地址|(?:个人|私人|本人|家庭|现居|常住|居住|住宅|租住)?住址|(?:收货|收件)(?:详细)?地址)${labelJoin}|(?:^|[\s；;，,。])地址[ \t]*[:=][ \t]*|家住[ \t]*))(${prefix})(${addressDetail})`,
  'gu',
);
const publicAddressContext = /(?:公司|门店|企业|仓库|商铺|工厂|展厅|园区|网点|自提点|营业厅|办公楼|营业场所|注册地址|公共地点|办公地址)[^。；;！？\r\n]{0,18}$/u;
const numberedAddress = new RegExp(
  String.raw`(${prefix})(${street}(?:${building})+(?:${residential}(?:${building})*)?)`,
  'gu',
);
const hasBuilding = new RegExp(building, 'u');
const structuredAddress = new RegExp(String.raw`^([ \t]*${prefix})(${addressDetail})`, 'u');
// A whole user message may be a pasted address with no label. Require a street and a numbered
// door/building, consume only address components, and leave other prose and public locations alone.
const door = String.raw`(?:[ \t]*\d{1,6}(?:[-－]\d{1,6})?[ \t]*(?:号院|号楼|号|栋|幢))`;
const unit = String.raw`(?:[ \t,，、]*[A-Za-z]?[0-9一二三四五六七八九十百零甲乙-]{1,12}[ \t]*(?:号院|号楼|单元|栋|幢|座|室|层|号))`;
const standaloneDistrict = String.raw`(?:[\p{Script=Han}]{1,8}?(?:(?<!小|社|园|校|景)(?:区)|县|旗)(?!街道))`;
const standalonePrefix = String.raw`(?:${admin}${gap})?(?:${area}${gap})?(?:${standaloneDistrict}${gap})?`;
const standaloneAddress = new RegExp(String.raw`^([ \t]*${standalonePrefix})(${street}${door}${unit}{0,6})([ \t。.!！]*)$`, 'u');
const standalonePublic = /(?:门店|店铺|营业|取货点|自提|仓库|公司|工厂|展厅|园区|网点|办公|商铺|公共|学校|医院|酒店|图书馆|车站|公交|地铁|订单|编号|实付|退款|金额)/u;
const standaloneProse = /^(?:这[是里]|那里|这里|请|麻烦|帮我|我[要住在到]|我们|他[们家住在]|她[们家住在]|查询|查[一下找]|搜索|导航|前往|去往|发(?:到|往|至)|送(?:到|往)|寄(?:到|往))/u;

function normalizedKey(key: string) {
  return key.normalize('NFKC').toLowerCase().replace(/[_ -]/g, '');
}
// Fold only one-code-unit punctuation/digits for detection. Unmatched text is copied byte-for-byte into the value.
function fold(value: string) {
  return value
    .replace(/[０-９Ａ-Ｚａ-ｚ＋－＝：　．]/g, (c) => c.normalize('NFKC'))
    .replace(/[\u00a0\u202f\u2007]/g, ' ')
    .replace(/[\u2010\u2011\u2212]/g, '-');
}

// V1: additive policies for CSEP tool envelopes. A name is routing information,
// never an exemption from the normal field and prose checks below.
type ToolObject = Record<string, unknown>;
const asObject = (v: unknown): ToolObject | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as ToolObject) : undefined;
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const toolNames = new Set([
  'database_execute',
  'run_python',
  'run_powershell',
  'xlsx_file',
  'conversation_attachment',
  'dingtalk_execute',
]);
const toolCounters = () => ({
  paired: 0,
  unlinked: 0,
  tables: 0,
  sheets: 0,
  mobileQueries: 0,
  replaced: 0,
  unsupported: 0,
});
export const columnKey = (label: string) => {
  const key = normalizedKey(label.trim());
  if (
    /^(?:收货人手机号|收件人手机号|联系电话|联系手机|个人手机号|客户手机号|手机号码|收货手机|recipientmobile|recipientphone)$/.test(
      key,
    )
  )
    return 'phone';
  if (/^(?:个人银行账号|个人收款账号|收款银行账号|收款银行卡号|个人银行卡号)$/.test(key)) return 'bankAccount';
  if (/^(?:居民身份证号|居民身份证号码|个人身份证号)$/.test(key)) return 'nationalId';
  if (/^(?:详细住址|家庭住址|个人住址|收货详细地址|收件详细地址)$/.test(key)) return 'shippingAddress';
  // Generic address columns may be stores or warehouses. Do not infer their purpose.
  if (genericAddressField.test(key)) return;
  if (transportCredentialField.test(key) || kinds.some((k) => exactFields[k].test(key))) return key;
};
function applyToolPolicies(
  root: ToolObject,
  stats: ReturnType<typeof toolCounters>,
  mask: (key: string, value: unknown) => unknown,
  editJson: (owner: ToolObject, key: string, edit: (obj: ToolObject) => void, binding?: unknown[]) => void,
  incomplete: () => void,
  fieldLookup?: PrivacyFieldLookup,
) {
  type Call = { name: string; owner: ToolObject; field: string; position: number };
  const skip = () => {
    stats.unsupported++;
    incomplete();
  };
  const scalar = (v: unknown) => v == null || ['string', 'boolean', 'number'].includes(typeof v);
  function table(entry: ToolObject) {
    const data = Array.isArray(entry.rows) ? entry : asObject(entry.data);
    if (!data || !Array.isArray(data.rows)) {
      skip();
      return;
    }
    const rows = data.rows,
      columns = data.columns;
    if (!rows.length) return;
    if (rows.length > 5000) return skip();
    if (rows.every((r) => !!asObject(r))) {
      // Named rows do not depend on iteration order. Never rename keys.
      let count = 0;
      for (const row of rows as ToolObject[]) {
        for (const key of Object.keys(row)) {
          if (++count > 20000) return skip();
          const field = key.length <= 80 && columnKey(key);
          if (field && scalar(row[key])) row[key] = mask(field, row[key]);
        }
      }
      stats.tables++;
      return;
    }
    if (!Array.isArray(columns) || !columns.length || columns.length > 256 || columns.length * rows.length > 20000)
      return skip();
    const labels: string[] = [];
    for (const c of columns) {
      const label = typeof c === 'string' ? c : asObject(c)?.name;
      if (typeof label !== 'string' || !label.trim() || label.length > 80) return skip();
      labels.push(normalizedKey(label.trim()));
    }
    if (
      new Set(labels).size !== labels.length ||
      !rows.every((row) => Array.isArray(row) && row.length === columns.length && row.every(scalar))
    )
      return skip();
    const fields = labels.map(columnKey);
    // A recognized business-only table is a valid no-op, not a parse failure.
    if (
      !fields.some(Boolean) &&
      !labels.every((label) => keep.test(label) && !/^(?:accountno|accountnumber|cardno|cardnumber)$/.test(label))
    )
      return skip();
    for (const row of rows)
      for (const [idx, field] of fields.entries()) if (field) row[idx] = mask(field, row[idx]);
    stats.tables++;
  }
  function sheet(range: unknown, entries: unknown) {
    if (typeof range !== 'string' || !Array.isArray(entries) || entries.length > 120) return skip();
    const bounds = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/.exec(range);
    if (!bounds) return skip();
    const col = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    const first = Number(bounds[2]), seen = new Set<string>();
    const cells: Array<{ cell: ToolObject; column: number; row: number }> = [];
    const rows = new Map<number, Map<number, string>>();
    for (const entry of entries) {
      const cell = asObject(entry);
      if (!cell || typeof cell.address !== 'string' || seen.has(cell.address)) return skip();
      const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(cell.address);
      if (
        !m ||
        col(m[1]) < col(bounds[1]) ||
        col(m[1]) > col(bounds[3]) ||
        Number(m[2]) < first ||
        Number(m[2]) > Number(bounds[4])
      )
        return skip();
      seen.add(cell.address);
      if (cell.state !== 'value') continue;
      if (cell.clipped === true || !scalar(cell.value)) {
        skip();
        continue;
      }
      const column = col(m[1]), row = Number(m[2]);
      const records = rows.get(row) ?? new Map<number, string>();
      records.set(column, typeof cell.value === 'string' && !cell.cachedFormula ? cell.value : '0');
      rows.set(row, records);
      cells.push({ cell, column, row });
    }
    const fieldAt = privacyHeaders([...rows].sort(([a], [b]) => a - b), columnKey);
    let typed = false;
    for (const { cell, column, row } of cells) {
      const field = fieldAt(row, column);
      if (field) { typed = true; cell.value = mask(field, cell.value); }
    }
    if (typed) stats.sheets++;
    else if (cells.length) skip();
  }
  function handle(call: Call, args: ToolObject, body: ToolObject) {
    if (body.error || body.isError || body.success === false) return skip();
    if (call.name === 'database_execute') {
      if (
        Array.isArray(args.args) &&
        args.args.length === 2 &&
        args.args[0] === 'query' &&
        typeof args.args[1] === 'string'
      )
        table(body);
      else skip();
    } else if (call.name === 'run_python' || call.name === 'run_powershell') {
      const exe = asObject(body.execution);
      if (!exe || exe.status !== 'finished' || exe.exitCode !== 0 || exe.truncated === true) return skip();
      if (typeof exe.stdout === 'string' && /^\s*\{/.test(exe.stdout)) editJson(exe, 'stdout', table);
    } else if (call.name === 'xlsx_file' || call.name === 'conversation_attachment') {
      if (
        args.operation !== body.operation ||
        (call.name === 'conversation_attachment'
          ? typeof args.attachmentId !== 'string' || args.attachmentId !== body.attachmentId
          : typeof args.path !== 'string' || !isSpreadsheetFormat(fileExtension(args.path)))
      )
        return skip();
      if (
        args.operation === 'xlsx_read_range' &&
        typeof args.sheet === 'string' &&
        body.sheet === args.sheet &&
        body.range === args.range
      )
        sheet(body.range, body.cells);
      else if (args.operation === 'xlsx_inspect' && Array.isArray(body.sheets) && body.sheets.length <= 16) {
        for (const s of body.sheets) {
          const item = asObject(s);
          if (item && asList(item.samples).length) sheet(item.usedRange, item.samples);
        }
      } else skip();
    }
  }
  function applyFields(body: ToolObject, source: unknown, id: string) {
    const fields = typeof source === 'string' ? fieldLookup?.(source, id) : undefined;
    if (!fields?.length) return false;
    for (const { path, field } of fields) {
      const key = columnKey(field), last = path.at(-1);
      if (!key || last === undefined) continue;
      let owner: unknown = body;
      for (const part of path.slice(0, -1)) {
        if (!owner || typeof owner !== 'object' || !Object.hasOwn(owner, part)) { owner = undefined; break; }
        owner = (owner as ToolObject)[part];
      }
      if (owner && typeof owner === 'object' && Object.hasOwn(owner, last)) {
        const target = owner as ToolObject;
        if (scalar(target[last])) target[last] = mask(key, target[last]);
      }
    }
    stats.sheets++;
    return true;
  }
  for (const group of ['messages', 'input']) {
    const items = asList(root[group]);
    if (items.length > 10000) {
      skip();
      continue;
    }
    const calls = new Map<string, Call | null>(),
      outputs = new Map<string, { owner: ToolObject; field: string; position: number } | null>();
    let events = 0;
    function add(id: unknown, owner: ToolObject, field: string, position: number, isCall: boolean) {
      if (++events > 2048 || typeof id !== 'string' || !id || id.length > 256) {
        skip();
        return;
      }
      if (isCall)
        calls.set(
          id,
          calls.has(id)
            ? null
            : { name: typeof owner.name === 'string' ? owner.name : '', owner, field, position },
        );
      else outputs.set(id, outputs.has(id) ? null : { owner, field, position });
    }
    for (const [i, v] of items.entries()) {
      const o = asObject(v);
      if (!o) continue;
      if (group === 'input' && o.type === 'function_call') add(o.call_id, o, 'arguments', i, true);
      else if (group === 'input' && o.type === 'function_call_output') add(o.call_id, o, 'output', i, false);
      else if (group === 'messages') {
        if (o.role === 'assistant')
          for (const c of asList(o.tool_calls)) {
            const call = asObject(c),
              fn = asObject(call?.function);
            if (call && fn) add(call.id, fn, 'arguments', i, true);
          }
        if (o.role === 'tool') add(o.tool_call_id, o, 'content', i, false);
        for (const b of asList(o.content)) {
          const part = asObject(b);
          if (!part) continue;
          if (part.type === 'tool_use' && o.role === 'assistant') add(part.id, part, 'input', i, true);
          if (part.type === 'tool_result' && o.role === 'user') add(part.tool_use_id, part, 'content', i, false);
        }
      }
    }
    if (events > 2048) continue;
    for (const [id, out] of outputs) {
      const c = calls.get(id);
      if (
        !c ||
        !out ||
        c.position >= out.position ||
        (c.field === 'input') !== (out.owner.type === 'tool_result')
      ) {
        stats.unlinked++;
        incomplete();
        outputs.set(id, null);
      }
    }
    for (const [id, call] of calls) {
      if (!call) continue;
      const output = outputs.get(id);
      const value = output?.owner[output.field];
      const hasFields = (source: unknown) => typeof source === 'string' && !!fieldLookup?.(source, id)?.length;
      const hasBoundFields = hasFields(value) || asList(value).some(block => hasFields(asObject(block)?.text));
      if (!toolNames.has(call.name) && !hasBoundFields) continue;
      if (output && output.position > call.position) stats.paired++;
      let params: ToolObject | undefined;
      editJson(call.owner, call.field, (args) => {
        params = args;
        if (call.name === 'dingtalk_execute') {
          const a = args.args;
          if (
            Object.keys(args).length === 1 &&
            Array.isArray(a) &&
            a.length === 5 &&
            a[0] === 'contact' &&
            a[1] === 'user' &&
            a[2] === 'search-mobile' &&
            a[3] === '--mobile' &&
            typeof a[4] === 'string'
          ) {
            a[4] = mask('phone', a[4]);
            stats.mobileQueries++;
          }
        }
      });
      const args = params;
      if (
        !args ||
        call.name === 'dingtalk_execute' ||
        !output ||
        output.owner.is_error === true ||
        output.owner.isError === true
      )
        continue;
      if (
        call.name === 'conversation_attachment' &&
        args.operation !== 'xlsx_inspect' &&
        args.operation !== 'xlsx_read_range' && args.operation !== 'xlsx_analyze'
      )
        continue;
      const apply = (source: unknown) => (obj: ToolObject) => {
        if (!applyFields(obj, source, id)) handle(call, args, obj);
      };
      // The TSV path is handled by the ordinary projection with cell boundaries.
      const databaseTsv = (source: unknown) => call.name === 'database_execute' && databaseQueryArgs(args) &&
        typeof source === 'string' && hasDatabaseTsvHeading(source);
      // Bind only after checking pairing and operation. Scripts may consume nested JSON budgets.
      const binding = ['database_execute', 'xlsx_file', 'conversation_attachment'].includes(call.name)
        ? [group, id, call.name, call.field, output.field, args] : undefined;
      if (Array.isArray(value)) {
        if (value.length > 32) {
          skip();
          continue;
        }
        for (const block of value) {
          const b = asObject(block);
          if (b && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') && !databaseTsv(b.text))
            editJson(b, 'text', apply(b.text), fieldLookup?.(String(b.text), id) ? undefined : binding);
        }
      } else if (!databaseTsv(value)) editJson(output.owner, output.field, apply(value), fieldLookup?.(String(value), id) ? undefined : binding);
    }
  }
}

type SourceFields = { text: string; fields: readonly PrivacyFieldSpan[] };
type IncrementalOptions = { cache: PrivacyProjectionCache; protocol: string; maskAddress?: boolean; maskTools?: boolean; types?: readonly Kind[]; staticPromptSections?: readonly string[]; sourceFields?: SourceFields };
type SmartSpan = readonly [number, number, Kind];

/** Local-only UTF-16 offsets into the original leaf, with an exclusive end. */
export type PrivacyCandidate = Readonly<{
  kind: Kind;
  start: number;
  end: number;
  source: 'rule' | 'ner' | 'column' | 'custom';
  score?: number;
  field?: string;
}>;
export type PrivacyRecognizer<Context = unknown> = (text: string, context?: Context) => readonly PrivacyCandidate[] | undefined;

export function privacyCandidates(spans: readonly SmartSpan[], source: PrivacyCandidate['source']): PrivacyCandidate[] {
  return spans.map(([start, end, kind]) => ({ start, end, kind, source }));
}

type PrivacyEdit = PrivacyCandidate & { alias: string };
// Compatibility while existing recognizers migrate from tuples.
type PrivacyMatch = PrivacyCandidate | SmartSpan;
function normalizePrivacyCandidate(match: PrivacyMatch): PrivacyCandidate {
  if ('kind' in match) return match;
  const [start, end, kind] = match;
  return { start, end, kind, source: 'ner' };
}

const textBlockTypes = new Set(['text', 'input_text', 'output_text']);
const opaqueToolBlock = /^(?:image|image_url|input_image|audio|input_audio|video|input_video|file|input_file|document|thinking|reasoning|redacted_thinking)$/;

// Exact, data-free result contracts. Never exempt a tool solely by name or by a name prefix.
function safeToolReceipt(name: string, value: unknown): boolean {
  if (Array.isArray(value)) {
    const part = asObject(value[0]);
    if (value.length !== 1 || !part || Object.keys(part).length !== 2 || !textBlockTypes.has(String(part.type)) || typeof part.text !== 'string') return false;
    value = part.text;
  }
  switch (name) {
    case 'find': return value === 'No matching files.' || value === 'No files found matching pattern';
    case 'grep': return value === 'No matching lines in the files searched.' || value === 'No matches found';
    case 'ls': return value === '(empty directory)';
    case 'mcp__playwright__browser_scroll': {
      if (typeof value === 'string') {
        // Check the original representation too: duplicate JSON keys must not hide an earlier free-text value.
        const member = '"(?:moved|atStart|atEnd)"\\s*:\\s*(?:true|false)';
        if (value.length > 192 || !new RegExp(`^\\s*\\{\\s*${member}\\s*,\\s*${member}\\s*,\\s*${member}\\s*\\}\\s*$`).test(value)) return false;
        try { value = JSON.parse(value); } catch { return false; }
      }
      const data = asObject(value);
      return !!data && Object.keys(data).sort().join(',') === 'atEnd,atStart,moved' &&
        [data.atEnd, data.atStart, data.moved].every(entry => typeof entry === 'boolean');
    }
    default: return false;
  }
}

function databaseQueryArgs(raw: unknown): boolean {
  try {
    const args = asObject(typeof raw === 'string' && raw.length <= 128_000 ? JSON.parse(raw) : raw)?.args;
    return Array.isArray(args) && args.length === 2 && args[0] === 'query' && typeof args[1] === 'string';
  } catch { return false; }
}

function exemptToolResults(body: ToolObject, databaseQueries?: WeakSet<ToolObject>): WeakSet<ToolObject> {
  const exempt = new WeakSet<ToolObject>();
  for (const group of ['input', 'messages']) {
    const calls = new Map<string, { name: string; index: number; type: string; args?: unknown } | null>();
    const results = new Map<string, { owner: ToolObject; field: string; index: number; type: string } | null>();
    const register = <T>(map: Map<string, T | null>, id: unknown, value: T) => {
      if (typeof id === 'string' && id.length > 0 && id.length <= 256) map.set(id, map.has(id) ? null : value);
    };
    for (const [index, raw] of asList(body[group]).entries()) {
      const item = asObject(raw);
      if (!item) continue;
      if (group === 'input') {
        if (item.type === 'function_call') register(calls, item.call_id, { name: String(item.name ?? ''), index, type: 'responses', args: item.arguments });
        if (item.type === 'function_call_output') register(results, item.call_id, { owner: item, field: 'output', index, type: 'responses' });
      } else {
        if (item.role === 'tool') register(results, item.tool_call_id, { owner: item, field: 'content', index, type: 'chat' });
        if (item.role === 'assistant') for (const raw of asList(item.tool_calls)) {
          const call = asObject(raw), fn = asObject(call?.function);
          if (call && fn) register(calls, call.id, { name: String(fn.name ?? ''), index, type: 'chat', args: fn.arguments });
        }
        for (const raw of asList(item.content)) {
          const block = asObject(raw);
          if (item.role === 'assistant' && block?.type === 'tool_use') register(calls, block.id, { name: String(block.name ?? ''), index, type: 'messages', args: block.input });
          if (item.role === 'user' && block?.type === 'tool_result') register(results, block.tool_use_id, { owner: block, field: 'content', index, type: 'messages' });
        }
      }
    }
    for (const [id, result] of results) {
      const call = calls.get(id);
      if (!result || !call || call.index >= result.index || call.type !== result.type) continue;
      const { owner, field, type } = result;
      if (databaseQueries && call.name === 'database_execute' && databaseQueryArgs(call.args) &&
        owner.is_error !== true && owner.isError !== true && (owner.status === undefined || owner.status === 'completed')) databaseQueries.add(owner);
      const keys = type === 'responses' ? ['type', 'id', 'call_id', 'output', 'status']
        : type === 'chat' ? ['role', 'tool_call_id', 'content', 'name'] : ['type', 'tool_use_id', 'content', 'is_error'];
      if (Object.keys(owner).every(key => keys.includes(key)) && (owner.is_error === undefined || owner.is_error === false) &&
        (owner.status === undefined || owner.status === 'completed') && safeToolReceipt(call.name, owner[field])) exempt.add(owner);
    }
  }
  return exempt;
}

// Keep JSON field names, numeric lexemes and untouched payloads; send only eligible text leaves to NER.
const toolArgumentProse = /^(?:text|message|body|subject|title|description|summary|note|notes|comment|remark|remarks|content|query|备注|正文|主题|说明)$/u;
const opaqueToolField = /^(?:tools|functions|metadata|file|imageurl|path|paths|.*path|script|code|sql|command|args|argv|patch|diff|oldtext|newtext|pattern|glob|url|href|endpoint|selector)$/u;
function visitToolText(value: unknown, edit: (text: string, path: readonly (string | number)[]) => string, key = '', depth = 0, argumentsOnly = false, path: readonly (string | number)[] = []): unknown {
  if (depth > 12) return value;
  const field = normalizedKey(key);
  if (field && (keep.test(field) || field.endsWith('account') || /^(?:tools|functions|metadata|file|imageurl)$/.test(field) ||
    (argumentsOnly && opaqueToolField.test(field)))) return value;
  if (typeof value === 'string') {
    if (!/^\s*[\[{]/.test(value) || value.startsWith('[[SEP_')) return !argumentsOnly || toolArgumentProse.test(field) ? edit(value, path) : value;
    if (value.length > 2 * 1024 * 1024) return value;
    try {
      const doc = parsePreservingNumbers(value, randomBytes(8).toString('hex'));
      // Bind a JSON leaf only to its actual path. Nested serialized values have their own namespace.
      const next = visitToolText(doc.parsed, (text, child) => doc.literals.has(text) ? text : edit(text, child), '', depth + 1, argumentsOnly, path.length ? [...path, '$json'] : path);
      return next === doc.parsed ? value : doc.encode(next);
    } catch {
      // A bracketed heading is prose, not a failed machine payload. Retain
      // JSON-shaped fragments verbatim so offsets cannot corrupt their grammar.
      const heading = /^\s*\[[^\r\n\[\]{}"]+\][ \t]*(?:\r?\n|\r)/u.test(value);
      return (heading || !/^\s*(?:\{|\[\s*(?:[\[{"]|-?\d|true\b|false\b|null\b))/u.test(value)) &&
        (!argumentsOnly || toolArgumentProse.test(field)) ? edit(value, path) : value;
    }
  }
  if (Array.isArray(value)) {
    const next = value.map((item, index) => visitToolText(item, edit, key, depth + 1, argumentsOnly, [...path, index]));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  const data = asObject(value);
  if (!data || (typeof data.type === 'string' && opaqueToolBlock.test(data.type))) return value;
  const entries = Object.entries(data).map(([field, old]) => [field, visitToolText(old, edit, field, depth + 1, argumentsOnly, [...path, field]), old] as const);
  return entries.some(([, next, old]) => next !== old) ? Object.fromEntries(entries.map(([field, next]) => [field, next])) : value;
}

// Only transform model-bound copies; tool content is optional for local input-only testing.
type PrivacyResultLeaf = { id: string; resultText: string; path: readonly (string | number)[]; databaseQuery?: true };

/** Recover row/field context for any JSON tool result, not just a named connector. */
export function* structuredPrivacyRecordViews(source: string) {
  function* records(value: unknown, path: (string | number)[], depth: number, recordSet?: readonly (string | number)[]): Generator<ReturnType<typeof privacyRecordView<{ field: string; value: string; path: (string | number)[]; column?: string }>>> {
    if (depth > 12) return;
    if (typeof value === 'string') {
      if (!/^\s*[\[{]/.test(value) || value.length > 2 * 1024 * 1024) return;
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch { return; }
      yield* records(parsed, path.length ? [...path, '$json'] : path, depth + 1);
      return;
    }
    if (Array.isArray(value)) {
      const rowSet = value.length > 0 && value.every(item => !!asObject(item)) ? path : undefined;
      for (const [i, item] of value.entries()) yield* records(item, [...path, i], depth + 1, rowSet);
      return;
    }
    const object = asObject(value);
    if (!object || (typeof object.type === 'string' && opaqueToolBlock.test(object.type))) return;
    const rows = asList(object.rows), columns = asList(object.columns);
    const labels = columns.map(col => typeof col === 'string' ? col : asObject(col)?.name);
    const table = labels.length > 0 && labels.length <= 256 && labels.every(label => typeof label === 'string' && !!label.trim() && label.length <= 80) &&
      new Set(labels.map(label => normalizedKey(String(label)))).size === labels.length && rows.length > 0 &&
      rows.every(row => Array.isArray(row) && row.length === labels.length && row.every(cell => cell == null || ['string', 'number', 'boolean'].includes(typeof cell)));
    if (table) for (const [i, row] of rows.entries()) {
      yield privacyRecordView((row as unknown[]).flatMap((cell, j) => typeof cell === 'string' ? [{ field: labels[j] as string, value: cell, path: [...path, 'rows', i, j], column: JSON.stringify([...path, 'rows', j]) }] : []));
    }
    const fields = Object.entries(object).filter(([key]) => !/^(?:tools|functions|metadata|file|imageurl)$/.test(normalizedKey(key)));
    const cells = fields.flatMap(([field, value]) => field.length <= 80 && !/[\r\n\t]/.test(field) && typeof value === 'string' && !/^\s*[\[{]/.test(value)
      ? [{ field, value, path: [...path, field], column: recordSet ? JSON.stringify([...recordSet, field]) : undefined }] : []);
    if (cells.length) yield privacyRecordView(cells);
    for (const [key, item] of fields) if (!(table && (key === 'rows' || key === 'columns'))) yield* records(item, [...path, key], depth + 1);
  }
  yield* records(source, [], 0);
}

export function columnPrivacyKind(field?: string): Kind | undefined {
  const key = field === undefined ? undefined : columnKey(field);
  return key ? kinds.find(kind => exactFields[kind].test(key)) : undefined;
}

export function isCoarseLocationField(field: string): boolean {
  return /^(?:(?:所在|所属|当前|收货|收件|居住|工作|户籍)?(?:省|省份|省市|市|城市|区县|行政区划)|(?:current|home|shipping|delivery|billing|work)?(?:city|province|district))$/u.test(normalizedKey(field.trim()));
}

export function isCoarseLocationCell(field: string | undefined, value: string): boolean {
  if (!field || !isCoarseLocationField(field)) return false;
  const clean = fold(value).trim();
  return /^(?:[\p{Script=Han}]{1,8}(?:[、，, /][\p{Script=Han}]{1,8}){0,2}|[A-Za-z]{2,20}(?:[ '-][A-Za-z]{2,20}){0,2})$/u.test(clean) &&
    !/(?:街道|大道|公路|路|街|巷|弄|小区|社区|公寓|花园|门牌|楼|室|单元|\bstreet\b|\broad\b|\bavenue\b)/iu.test(clean);
}

// Offline city stems from Administrative-divisions-of-China/dist/cities.json (市 entries only),
// plus the four municipalities. Only complete administrative names are recognized.
const administrativeCities = new Set(`北京 天津 上海 重庆
石家庄 唐山 秦皇岛 邯郸 邢台 保定 张家口 承德 沧州 廊坊 衡水
太原 大同 阳泉 长治 晋城 朔州 晋中 运城 忻州 临汾 吕梁
呼和浩特 包头 乌海 赤峰 通辽 鄂尔多斯 呼伦贝尔 巴彦淖尔 乌兰察布
沈阳 大连 鞍山 抚顺 本溪 丹东 锦州 营口 阜新 辽阳 盘锦 铁岭 朝阳 葫芦岛
长春 吉林 四平 辽源 通化 白山 松原 白城
哈尔滨 齐齐哈尔 鸡西 鹤岗 双鸭山 大庆 伊春 佳木斯 七台河 牡丹江 黑河 绥化
南京 无锡 徐州 常州 苏州 南通 连云港 淮安 盐城 扬州 镇江 泰州 宿迁
杭州 宁波 温州 嘉兴 湖州 绍兴 金华 衢州 舟山 台州 丽水
合肥 芜湖 蚌埠 淮南 马鞍山 淮北 铜陵 安庆 黄山 滁州 阜阳 宿州 六安 亳州 池州 宣城
福州 厦门 莆田 三明 泉州 漳州 南平 龙岩 宁德
南昌 景德镇 萍乡 九江 新余 鹰潭 赣州 吉安 宜春 抚州 上饶
济南 青岛 淄博 枣庄 东营 烟台 潍坊 济宁 泰安 威海 日照 临沂 德州 聊城 滨州 菏泽
郑州 开封 洛阳 平顶山 安阳 鹤壁 新乡 焦作 濮阳 许昌 漯河 三门峡 南阳 商丘 信阳 周口 驻马店
武汉 黄石 十堰 宜昌 襄阳 鄂州 荆门 孝感 荆州 黄冈 咸宁 随州
长沙 株洲 湘潭 衡阳 邵阳 岳阳 常德 张家界 益阳 郴州 永州 怀化 娄底
广州 韶关 深圳 珠海 汕头 佛山 江门 湛江 茂名 肇庆 惠州 梅州 汕尾 河源 阳江 清远 东莞 中山 潮州 揭阳 云浮
南宁 柳州 桂林 梧州 北海 防城港 钦州 贵港 玉林 百色 贺州 河池 来宾 崇左
海口 三亚 三沙 儋州
成都 自贡 攀枝花 泸州 德阳 绵阳 广元 遂宁 内江 乐山 南充 眉山 宜宾 广安 达州 雅安 巴中 资阳
贵阳 六盘水 遵义 安顺 毕节 铜仁
昆明 曲靖 玉溪 保山 昭通 丽江 普洱 临沧
拉萨 日喀则 昌都 林芝 山南 那曲
西安 铜川 宝鸡 咸阳 渭南 延安 汉中 榆林 安康 商洛
兰州 嘉峪关 金昌 白银 天水 武威 张掖 平凉 酒泉 庆阳 定西 陇南
西宁 海东 银川 石嘴山 吴忠 固原 中卫 乌鲁木齐 克拉玛依 吐鲁番 哈密`.split(/\s+/u));
const administrativeProvinces = new Set('河北 山西 辽宁 吉林 黑龙江 江苏 浙江 安徽 福建 江西 山东 河南 湖北 湖南 广东 海南 四川 贵州 云南 陕西 甘肃 青海 台湾'.split(' '));
const administrativeRegions = ['内蒙古自治区', '广西壮族自治区', '西藏自治区', '宁夏回族自治区', '新疆维吾尔自治区', '香港特别行政区', '澳门特别行政区'];
const administrativeNames = [...Array.from(administrativeCities, name => `${name}市`),
  ...Array.from(administrativeProvinces, name => `${name}省`), ...administrativeRegions];
const administrationByInitial = new Map<string, Array<{ name: string; stemLength: number }>>();
for (const name of administrativeNames) {
  const names = administrationByInitial.get(name[0]) ?? [];
  const stemLength = name.replace(/(?:壮族自治区|回族自治区|维吾尔自治区|特别行政区|自治区|[市省])$/u, '').length;
  names.push({ name, stemLength });
  administrationByInitial.set(name[0], names);
}
const personLabel = /(?:姓名|联系人|收件人|收货人|经办人|负责人|(?:^|[^\w])(?:name|(?:full|real|contact|recipient|customer)[ _-]?name))[\t ]*["']?[\t ]*[:：=][\t ]*["']?[\t ]*$/iu;
const isExplicitPersonField = (field?: string) => !!field &&
  (columnPrivacyKind(field) === 'person' || /^(?:name|联系人|收件人|收货人|经办人|负责人)$/u.test(normalizedKey(field.trim())));

function isAdministrativePersonFalsePositive(text: string, start: number, end: number, field?: string): boolean {
  if (isExplicitPersonField(field) || personLabel.test(text.slice(Math.max(0, start - 48), start))) return false;
  // Do not match a partial stem, a bare name, or a prefix of a common non-administrative word.
  // Match the stem or the full name; the suffix must exist in the original context.
  return (administrationByInitial.get(text[start]) ?? []).some(({ name, stemLength }) => {
    const after = text[start + name.length] ?? '';
    return (end - start === stemLength || end - start === name.length) && text.startsWith(name, start) &&
      !(name.endsWith('市') && /[场值井盈净售]/u.test(after)) && !(name.endsWith('省') && after === '份');
  });
}

const organizationNameEnding = /(?:公司|集团|银行|有限合伙|事务所|委员会|协会|学校|医院|分店|分行|工作室|大学|研究院|中心)$/u;

function conflictsWithPrivacyColumn(kind: Kind, value: string, field?: string): boolean {
  const declared = columnPrivacyKind(field);
  return (field !== undefined && isPrivacyBusinessField(field)) ||
    (kind === 'address' && isCoarseLocationCell(field, value)) ||
    (declared !== undefined && declared !== kind) ||
    (kind === 'person' && (organizationNameEnding.test(fold(value).trim()) ||
      isAdministrativePersonFalsePositive(value.trim(), 0, value.trim().length, field)));
}

/** In a promoted column, a different shape alone is not a reason to leave a value exposed. */
export function privacyColumnCandidate(kind: Kind, value: string, offset: number, field?: string): PrivacyCandidate | undefined {
  if (!columnSampleKey(value) || conflictsWithPrivacyColumn(kind, value, field)) return;
  const start = offset + value.length - value.trimStart().length;
  const end = offset + value.trimEnd().length;
  return { kind, start, end, source: 'column' };
}

// Shape checks are evidence only alongside a declared field, or for a valid email.
function compatiblePrivacyColumnValue(kind: Kind, value: string): boolean {
  const clean = fold(value).trim();
  if (/[\r\n\t]/.test(clean) || clean.length > 512) return false;
  if (kind === 'person') return !organizationNameEnding.test(clean) &&
    /^(?:\p{Script=Han}{2,8}(?:[·•]\p{Script=Han}{1,8}){0,3}|\p{L}{2,}(?:['’ -]\p{L}{1,}){1,4})$/u.test(clean);
  if (kind === 'phone') return /^(?:(?:\+?86|0086))?1[3-9]\d{9}$/.test(clean.replace(/[ -]/g, ''));
  if (kind === 'identity') return /^\d{17}[\dXx]$/.test(clean.replace(/[ -]/g, ''));
  if (kind === 'bank') return /^\d(?:[. -]?\d){7,33}$/.test(clean);
  if (kind === 'address') return hasBuilding.test(clean.slice(addressRegionHead.exec(clean)![0].length));
  return extraKind(kind) && validExtra(kind, clean);
}

type ColumnEvidenceCell = { value: string; field?: string; source: string; start: number; end: number };

/** Whole-value votes use real detector spans, never the inferred replacements. */
export function inferPrivacyColumnKind(cells: readonly ColumnEvidenceCell[], threshold: number,
  enabled: readonly Kind[], spans: (source: string) => readonly SmartSpan[] | undefined): Kind | undefined {
  if (threshold >= 1 || !cells.length || cells.some(cell => cell.field && isPrivacyBusinessField(cell.field))) return;
  const votes = new Map<Kind, number>();
  for (const cell of cells) {
    const declared = columnPrivacyKind(cell.field);
    const left = cell.start + cell.value.length - cell.value.trimStart().length;
    const right = cell.start + cell.value.trimEnd().length;
    const labels = new Set((spans(cell.source) ?? []).flatMap(([a, b, kind]) => a === left && b === right &&
      !(kind === 'person' && isAdministrativePersonFalsePositive(cell.source, a, b, cell.field)) ? [kind] : []));
    if (declared && compatiblePrivacyColumnValue(declared, cell.value)) labels.add(declared);
    if (compatiblePrivacyColumnValue('email', cell.value)) labels.add('email');
    if (labels.size > 1) return;
    const kind = labels.values().next().value;
    if (kind) votes.set(kind, (votes.get(kind) ?? 0) + 1);
  }
  if (votes.size !== 1) return;
  const [kind, count] = votes.entries().next().value!;
  if (count / cells.length < threshold || !enabled.includes(kind)) return;
  // A run of identifier-shaped numbers is not proof of phone/account semantics.
  if (kind !== 'person' && kind !== 'email' && !cells.some(cell => columnPrivacyKind(cell.field) === kind)) return;
  if (cells.some(cell => conflictsWithPrivacyColumn(kind, cell.value, cell.field))) return;
  return kind;
}

export function isPrivacyBusinessField(label: string) {
  return /^(?:订单(?:号|编号)|(?:交易)?流水(?:号|编号)|交易(?:号|编号|金额|日期|时间)|金额|余额|数量|单价|(?:order|transaction)(?:id|no|number)|(?:transaction)?amount|balance|qty|quantity|price)$/u.test(normalizedKey(label.trim()));
}
export function visitClientPrivacyText(body: unknown, edit: (text: string, source: 'user' | 'assistant' | 'tool', leaf?: PrivacyResultLeaf) => string,
  maskTools = true) {
  const doc = asObject(body);
  const input = doc?.input ?? doc?.messages;
  if (typeof doc?.input === 'string') { doc.input = edit(doc.input, 'user'); return; }
  if (!doc || !Array.isArray(input)) return;
  const databaseQueries = new WeakSet<ToolObject>();
  const exempt = maskTools ? exemptToolResults(doc, databaseQueries) : undefined;
  function visitResult(owner: ToolObject, field: string) {
    if (exempt?.has(owner)) return;
    const id = owner.call_id ?? owner.tool_call_id ?? owner.tool_use_id;
    const visit = (body: unknown) => visitToolText(body, (text, path) => edit(text, 'tool',
      typeof body === 'string' && typeof id === 'string' ? { id, resultText: body, path,
        ...(path.length === 0 && databaseQueries.has(owner) ? { databaseQuery: true as const } : {}) } : undefined));
    const value = owner[field];
    owner[field] = Array.isArray(value) ? value.map(part => {
      const block = asObject(part);
      if (!block || !textBlockTypes.has(String(block.type)) || typeof block.text !== 'string') return visit(part);
      const text = visit(block.text);
      return text === block.text ? part : { ...block, text };
    }) : visit(value);
  }
  function visitArguments(owner: ToolObject, field: string) {
    if (Object.hasOwn(owner, field)) owner[field] = visitToolText(owner[field], text => edit(text, 'tool'), '', 0, true);
  }
  for (let i = input.length - 1; i >= 0; i--) {
    const item = asObject(input[i]);
    if (!item) continue;
    if (item.type === 'function_call_output') {
      if (maskTools) visitResult(item, 'output');
      continue;
    }
    if (maskTools && (item.role === 'tool' || item.role === 'function')) {
      visitResult(item, 'content');
      continue;
    }
    if (item.type === 'function_call') {
      if (maskTools) visitArguments(item, 'arguments');
      continue;
    }
    if ((item.role !== 'user' && item.role !== 'assistant') || (item.type && item.type !== 'message')) continue;
    const source = item.role;
    if (maskTools && source === 'assistant') for (const raw of asList(item.tool_calls)) {
      const fn = asObject(asObject(raw)?.function);
      if (fn) visitArguments(fn, 'arguments');
    }
    const content = item.content;
    if (typeof content === 'string') item.content = edit(content, source);
    else if (Array.isArray(content)) for (const part of content) {
      const block = asObject(part);
      if (!block) continue;
      if (['text', 'input_text', 'output_text'].includes(String(block.type)) && typeof block.text === 'string') block.text = edit(block.text, source);
      else if (maskTools && source === 'user' && block.type === 'tool_result') visitResult(block, 'content');
      else if (maskTools && source === 'assistant' && block.type === 'tool_use') visitArguments(block, 'input');
    }
  }
}

export type ConversationPrivacyFeedbackScope = {
  historyPrefix?: string;
  turnContext?: string;
  inlineAttachmentContext?: string;
  toolResultIds?: ReadonlySet<string>;
  attachmentResultIds?: ReadonlySet<string>;
};

// Feedback is scoped separately from projection: historical messages still go through all protection.
export function hasCurrentTurnPrivacyReplacement(original: unknown, projected: unknown, resolve: PrivacyAliasLookup,
  attachmentAlias?: PrivacyAliasLookup, options?: ConversationPrivacyFeedbackScope): boolean {
  const raw = asObject(original), masked = asObject(projected);
  const before = raw?.input ?? raw?.messages, after = masked?.input ?? masked?.messages;
  function changed(source: unknown, result: unknown, preMasked = false): boolean {
    if (typeof result !== 'string') {
      if (Array.isArray(result)) return result.some((value, i) => changed(asList(source)[i], value, preMasked));
      const record = asObject(result), prior = asObject(source);
      return !!record && !(typeof record.type === 'string' && opaqueToolBlock.test(record.type)) &&
        Object.entries(record).some(([key, value]) => changed(prior?.[key], value, preMasked));
    }
    if (!preMasked && source === result) return false;
    const remaining = new Map<string, number>();
    if (typeof source === 'string') for (const [alias] of source.matchAll(tokenPattern)) remaining.set(alias, (remaining.get(alias) ?? 0) + 1);
    for (const [alias] of result.matchAll(tokenPattern)) {
      const count = remaining.get(alias) ?? 0;
      if (count) remaining.set(alias, count - 1);
      if (resolve(alias) !== undefined && (!count || (preMasked && attachmentAlias?.(alias) !== undefined))) return true;
    }
    return false;
  }
  // Map a source offset into the projected block without classifying any text again.
  function projectedOffset(source: string, result: string, offset: number): number | undefined {
    let from = 0, to = 0;
    for (const match of result.matchAll(tokenPattern)) {
      const literal = result.slice(to, match.index);
      if (!source.startsWith(literal, from)) return undefined;
      if (offset <= from + literal.length) return to + offset - from;
      from += literal.length;
      const original = source.startsWith(match[0], from) ? match[0] : resolve(match[0]);
      if (!original || !source.startsWith(original, from)) return undefined;
      from += original.length;
      to = match.index + match[0].length;
      if (from >= offset) return to;
    }
    if (source.startsWith(result.slice(to), from)) return to + offset - from;
    return undefined;
  }
  const historyPrefix = options?.historyPrefix;
  const turnContext = options?.turnContext;
  const inline = options?.inlineAttachmentContext;
  function userChanged(source: unknown, result: unknown, appendedContext = false) {
    if (typeof source !== 'string' || typeof result !== 'string') return false;
    if (appendedContext && turnContext && source === turnContext) {
      // Supplemental context can include old attachment metadata. Only the current inline attachment counts here.
      if (!inline) return false;
      const start = source.indexOf(inline), end = start + inline.length;
      if (start < 0) return false;
      const a = projectedOffset(source, result, start), b = projectedOffset(source, result, end);
      return a !== undefined && b !== undefined && changed(inline, result.slice(a, b), true);
    }
    if (historyPrefix && source.startsWith(historyPrefix)) {
      const start = projectedOffset(source, result, historyPrefix.length);
      return start !== undefined && changed(source.slice(historyPrefix.length), result.slice(start));
    }
    return changed(source, result);
  }
  if (typeof after === 'string') return userChanged(before, after);
  if (!Array.isArray(after) || !Array.isArray(before) || after.length !== before.length) return false;
  const exempt = exemptToolResults(masked!);
  const resultChanged = (owner: ToolObject, prior: ToolObject | undefined, field: string) => {
    const id = owner.call_id ?? owner.tool_call_id ?? owner.tool_use_id;
    const key = typeof id === 'string' ? id.split('|')[0]! : undefined;
    if (exempt.has(owner) || (options?.toolResultIds && (key === undefined || !options.toolResultIds.has(key)))) return false;
    return changed(prior?.[field], owner[field], key !== undefined && options?.attachmentResultIds?.has(key) === true);
  };
  for (let i = after.length - 1; i >= 0; i--) {
    const item = asObject(after[i]), prior = asObject(before[i]);
    if (!item) continue;
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (resultChanged(item, prior, 'output')) return true;
      continue;
    }
    if (item.role === 'tool' || item.role === 'function') {
      if (resultChanged(item, prior, 'content')) return true;
      continue;
    }
    if (item.role !== 'user' || (item.type && item.type !== 'message')) continue;
    if (typeof item.content === 'string') return userChanged(prior?.content, item.content);
    const blocks = asList(item.content), previous = asList(prior?.content);
    const toolEnvelope = blocks.some(value => asObject(value)?.type === 'tool_result');
    // The SDK can serialize a tool-result image as its own user-role message.
    const toolImage = asObject(blocks[0])?.text === 'Attached image(s) from tool result:' &&
      blocks.slice(1).some(value => asObject(value)?.type === 'image_url');
    if (toolImage) continue;
    if (toolEnvelope) {
      if (blocks.some((value, index) => {
        const block = asObject(value);
        return block?.type === 'tool_result' && resultChanged(block, asObject(previous[index]), 'content');
      })) return true;
      continue;
    }
    if (!blocks.length) continue;
    return blocks.some((value, index) => {
      const block = asObject(value);
      return !!block && textBlockTypes.has(String(block.type)) &&
        userChanged(asObject(previous[index])?.text, block.text, index === blocks.length - 1 && blocks.length > 1);
    });
  }
  return false;
}

// Keep code out of statistical recognition without dropping the surrounding prose.
// Replace with UTF-16-width blanks so worker offsets still point into the original.
function smartCodeRanges(text: string): Array<[number, number]> {
  const fences = /^ {0,3}(`{3,}|~{3,})[^\r\n]*/gm;
  const ranges: Array<[number, number]> = [];
  let opening: RegExpExecArray | null;
  while ((opening = fences.exec(text))) {
    const marker = opening[1];
    const close = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}[^\\S\\r\\n]*\\r?$`, 'gm');
    close.lastIndex = fences.lastIndex;
    const ending = close.exec(text);
    const end = ending ? close.lastIndex : text.length;
    ranges.push([opening.index, end]);
    fences.lastIndex = end;
  }
  return ranges;
}
export function clientPrivacyNerInput(text: string) {
  let cursor = 0, output = '';
  for (const [start, end] of smartCodeRanges(text)) {
    output += text.slice(cursor, start) + text.slice(start, end).replace(/[^\r\n]/g, ' ');
    cursor = end;
  }
  return cursor ? output + text.slice(cursor) : text;
}
export function smartTextEligible(text: string) {
  const stripped = text.trim();
  if (stripped.length < 2 || /^<[^>]+>/.test(stripped)) return false;
  if (/^[\[{]/.test(stripped)) {
    try { JSON.parse(stripped); return false; } catch { /* Bracketed prose is not JSON. */ }
  }
  return true;
}

// Align rule edits with NER offsets on the original text. Existing aliases from
// earlier messages are not rule edits of the current leaf.
function originalForMerge(text: string, lookup: (alias: string) => { raw: string; kind: Kind } | undefined) {
  const rules: PrivacyEdit[] = [];
  let delta = 0;
  const input = text.replace(tokenPattern, (alias: string, _kind: string, index: number) => {
    const value = lookup(alias);
    if (!value) return alias;
    const start = index + delta;
    rules.push({ start, end: start + value.raw.length, alias, kind: value.kind, source: 'rule' });
    delta += value.raw.length - alias.length;
    return value.raw;
  });
  return { input, rules };
}

// NER decides whether text is sensitive. Only a leading administrative region may
// remain visible; do not infer sensitivity from street syntax or surrounding words.
const addressRegionHead = new RegExp(String.raw`^\s*${standalonePrefix}`, 'u');

function checkPrivacyCandidates(text: string, candidates: readonly PrivacyCandidate[], maskAddress: boolean,
  fields?: readonly PrivacyFieldSpan[]): PrivacyCandidate[] {
  const eligibleForNer = smartTextEligible(clientPrivacyNerInput(text));
  if (!eligibleForNer && !candidates.some(candidate => candidate.source === 'column')) return [];
  const code = smartCodeRanges(text);
  const view = fold(text);
  const selected: PrivacyCandidate[] = [];
  const aliases = [...text.matchAll(tokenPattern)].map(m => [m.index!, m.index! + m[0].length]);
  for (const candidate of candidates) {
    if (!eligibleForNer && candidate.source !== 'column') continue;
    const { start, end, kind } = candidate;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > text.length ||
        !kinds.includes(kind) || /[\uDC00-\uDFFF]/.test(text.charAt(start)) || /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) continue;
    if ((kind === 'address' && !maskAddress) || code.some(([left, right]) => start < right && left < end)) continue;
    if (kind === 'person' && candidate.source === 'ner' && isAdministrativePersonFalsePositive(text, start, end,
      candidate.field ?? fields?.find(field => field.start <= start && end <= field.end)?.field)) continue;
    const region = kind === 'address' ? addressRegionHead.exec(view.slice(start, end))![0].length : 0;
    let cursor = start + region;
    // Do not re-encode an existing alias; cover the candidate on both sides of it.
    for (const [a, b] of aliases) {
      if (b <= cursor) continue;
      if (a >= end) break;
      if (cursor < a) selected.push({ ...candidate, start: cursor, end: a });
      cursor = b;
    }
    if (cursor < end) selected.push({ ...candidate, start: cursor });
  }
  const merged: PrivacyCandidate[] = [];
  for (const candidate of selected.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged.at(-1);
    if (!previous || previous.end <= candidate.start) { merged.push(candidate); continue; }
    const preferred = candidate.kind === 'credential' ? candidate : previous;
    merged[merged.length - 1] = { kind: preferred.kind, source: preferred.source,
      start: previous.start, end: Math.max(previous.end, candidate.end) };
  }
  return merged;
}

// Keep rule edits as the baseline during migration. New recognizers only supply candidates.
function resolvePrivacyEdits(input: string, rules: readonly PrivacyEdit[], matches: readonly PrivacyMatch[],
  enabled: ReadonlySet<Kind>, maskAddress: boolean, replace: (candidate: PrivacyCandidate, raw: string) => string,
  onSupersede: (kind: Kind, count: number) => void, fields?: readonly PrivacyFieldSpan[]): PrivacyEdit[] {
  const edits = [...rules];
  const candidates = matches.map(normalizePrivacyCandidate).filter(match => enabled.has(match.kind));
  for (const candidate of checkPrivacyCandidates(input, candidates, maskAddress, fields)) {
    const { start, end, kind } = candidate;
    const add = (left: number, right: number) => {
      if (left >= right) return false;
      const span = left === start && right === end ? candidate : { kind, source: candidate.source, start: left, end: right };
      const raw = input.slice(left, right), alias = replace(span, raw);
      if (alias === raw) return false;
      edits.push({ ...span, alias });
      return true;
    };
    const overlaps = edits.filter(edit => start < edit.end && edit.start < end).sort((a, b) => a.start - b.start);
    if (overlaps.length && overlaps.every(edit => edit.kind === kind)) {
      const left = Math.min(start, overlaps[0].start), right = Math.max(end, overlaps[overlaps.length - 1].end);
      if (overlaps.length === 1 && left === overlaps[0].start && right === overlaps[0].end) continue;
      if (add(left, right)) {
        for (const edit of overlaps) edits.splice(edits.indexOf(edit), 1);
        onSupersede(kind, overlaps.length);
      }
      continue;
    }
    // Preserve existing rule aliases and cover the remaining parts of the candidate.
    let cursor = start;
    for (const edit of overlaps) {
      add(cursor, edit.start);
      cursor = edit.end;
    }
    add(cursor, end);
  }
  return edits;
}

// Knowledge ingestion uses fixed labels, not the chat alias generator or reverse map.
export function redactKnowledgeText(text: string, detected: readonly PrivacyMatch[], selected: readonly Kind[] = kinds.filter(kind => kind !== 'address'), replacement?: (kind: Kind, original: string) => string | undefined, fields?: readonly PrivacyFieldSpan[]) {
  const plan = prepareGatewayPrivacyBody(JSON.stringify({ input: text }), undefined,
    { cache: new PrivacyProjectionCache(), protocol: 'responses', types: selected, sourceFields: fields && { text, fields } }, source => source === text ? detected : undefined);
  try {
    if (plan.fallback) throw new Error('本机脱敏未完成');
    const labels: Record<Kind, string> = { phone: '手机号', identity: '身份证号', bank: '金融账号', address: '地址',
      email: '邮箱', account: '个人账号', ip_address: 'IP', url: '链接', credential: '凭证', private_date: '个人日期时间', person: '姓名' };
    let replacements = 0;
    const output = (JSON.parse(plan.body) as { input: string }).input;
    const markdown = output.replace(tokenPattern, (alias: string, label: string) => {
      const raw = plan.auditValue(alias);
      if (raw === undefined) return alias;
      const kind = label.toLowerCase() as Kind;
      replacements++;
      return replacement?.(kind, raw) ?? `[${labels[kind]}已隐藏]`;
    });
    return { markdown, replacements };
  } finally { plan.dispose(); }
}

type CandidateLookup = PrivacyRecognizer<PrivacyResultLeaf> | ((text: string, leaf?: PrivacyResultLeaf) => readonly PrivacyMatch[] | undefined);
type AliasFactory = (kind: Kind, raw: string) => string;

export type PrivacyAliasLookup = (alias: string) => string | undefined;
export function prepareGatewayPrivacyBody(original: string, scope?: PrivacyTaskScope, options?: IncrementalOptions, smart?: CandidateLookup, aliasFor?: AliasFactory, lookup?: PrivacyAliasLookup, fieldLookup?: PrivacyFieldLookup) {
  const projected = projectBody(original, scope, options, smart, aliasFor, undefined, undefined, undefined, undefined, lookup, fieldLookup);
  if ((!options && !smart) || (!projected.incremental.retry && !projected.fallback)) return projected;
  // Bad model output or a cache failure must not bypass the deterministic rules.
  projected.dispose();
  const full = projectBody(original, scope, undefined, smart, aliasFor, options?.maskAddress, options?.maskTools, options?.types, options?.staticPromptSections, lookup, fieldLookup, options?.sourceFields);
  full.incremental.retry = true;
  return full;
}

function projectBody(original: string, scope?: PrivacyTaskScope, options?: IncrementalOptions, smart?: CandidateLookup,
  aliasFor?: AliasFactory, maskAddress = options?.maskAddress !== false, maskTools = options?.maskTools !== false,
  selected = options?.types, staticPromptSections = options?.staticPromptSections, lookup?: PrivacyAliasLookup, fieldLookup?: PrivacyFieldLookup,
  sourceFields = options?.sourceFields) {
  const enabled = new Set(selected ?? kinds);
  maskAddress = maskAddress && enabled.has('address');
  const incremental = { enabled: false, hits: 0, misses: 0, reusedChars: 0, toolHits: 0, toolReusedChars: 0, retry: false };
  const toolPolicy = toolCounters();
  const restoration = { exact: 0, repaired: 0, unknown: 0, wrongField: 0, incomplete: 0, limited: 0 };
  const masked = totals(),
    review = totals();
  // Track incomplete fragments independently: one unsupported tool must not invalidate unrelated history.
  let incompleteCount = 0, visited = 0;
  let exemptResults: WeakSet<ToolObject> | undefined;
  const databaseQueries = new WeakSet<ToolObject>();
  // A failed RNG must fall back to observation, never to a predictable request ID.
  let nonce: string;
  let context: ReturnType<typeof deriveKey>;
  try {
    nonce = randomBytes(8).toString('hex');
    context = deriveKey(scope);
  } catch {
    return {
      body: original,
      incremental,
      toolPolicy,
      masked,
      review,
      partial: true,
      fallback: true,
      tokenPrefix: '',
      mode: 'request' as const,
      restoration,
      auditValue: (_alias: string): string | undefined => undefined,
      restoreText: (s: string) => s,
      restoreField: (_key: string, s: string) => s,
      dispose: () => {},
    };
  }
  const prefix = '[[SEP_';
  const byValue = new Map<string, string>();
  const values = new Map<string, { kind: Kind; raw: string; numeric: boolean; mixed?: boolean }>()
  const lookupValues = new Map<string, { kind: Kind; raw: string; numeric: boolean; mixed?: boolean }>();
  let literals = new Map<string, string>();
  function token(kind: Kind, raw: string, numeric = false) {
    if (!enabled.has(kind) || (kind === 'address' && !maskAddress)) return raw;
    const key = `${kind}:${numeric ? 'n' : 's'}:${raw}`;
    let alias = byValue.get(key);
    if (!alias) {
      // The encrypted history has its own retention policy. Request-local
      // aliases must still mask and round-trip values that are too large to retain.
      if (aliasFor) alias = aliasFor(kind, raw);
      else {
        const entity = createHmac('sha256', context.key)
          .update(JSON.stringify(['entity', kind, entityValue(kind, raw)]))
          .digest('hex')
          .slice(0, 16);
        const variant = createHmac('sha256', context.key)
          .update(JSON.stringify(['variant', key]))
          .digest('hex')
          .slice(0, 12);
        alias = `${prefix}${kind.toUpperCase()}_${entity}_${variant}]]`;
      }
      const existing = values.get(alias);
      if (existing) {
        if (existing.kind !== kind || existing.raw !== raw) throw new Error('duplicate privacy alias');
        if (existing.numeric !== numeric) existing.mixed = true;
      } else {
        values.set(alias, { kind, raw, numeric });
      }
      byValue.set(key, alias);
    }
    masked[kind]++;
    return alias;
  }
  // Cache only an exact splice recipe. Re-read values from this request, never from history.
  // Replaying token() also preserves numeric type, request limits, and the current reverse scope.
  let task = '', role = '', group = '';
  function standaloneAddressSlot(key: string, depth: number, embedded: number) {
    if (embedded) return false;
    return (group === 'input' && key === 'input' && depth === 0) ||
      ((group === 'input' || group === 'messages') && depth === 2 && (key === 'output' || key === 'content'));
  }
  function plainUserAddress(source: string) {
    if (!maskAddress || source.length > 160) return;
    const found = standaloneAddress.exec(fold(source));
    if (!found || standalonePublic.test(found[0]) || standaloneProse.test(found[0].trimStart())) return;
    const start = found[1].length, end = start + found[2].length;
    return source.slice(0, start) + token('address', source.slice(start, end)) + source.slice(end);
  }
  const pending = new Map<string, ProjectionPlan>();
  let pendingWeight = 0;
  function reuse(source: string, binding: unknown[], tool: boolean, compute: () => string): string {
    if (!options || !task || incremental.retry || !source || source.length > 2 * 1024 * 1024)
      return compute();
    let key: string;
    let plan: ProjectionPlan | undefined;
    try {
      // UTF-16 preserves distinct unpaired surrogates. Include the policy phase and all semantic inputs.
      key = createHmac('sha256', context.key)
        .update(JSON.stringify(['projection-v7', options.protocol, maskAddress, maskTools, selected, group, role, tool, binding]))
        .update(source, 'utf16le').digest('hex');
      plan = options.cache.get(task, key);
    } catch {
      incremental.retry = true;
      return compute();
    }
    if (plan) {
      if (visited + plan.visited > (tool ? 50000 : 100000)) return compute();
      let cursor = 0, out = '';
      for (const span of plan.spans) {
        const end = span.start + span.length;
        if (span.start < cursor || end > source.length || span.length <= 0 || !kinds.includes(span.kind)) {
          incremental.retry = true;
          return source;
        }
        const raw = source.slice(span.start, end);
        const alias = token(span.kind, raw, span.numeric);
        if (alias === raw) {
          incremental.retry = true;
          return source;
        }
        out += source.slice(cursor, span.start) + (span.numeric ? JSON.stringify(alias) : alias);
        cursor = end;
      }
      visited += plan.visited;
      for (const kind of kinds) review[kind] += plan.review[kind];
      toolPolicy.tables += plan.tables;
      toolPolicy.sheets += plan.sheets;
      toolPolicy.replaced += plan.replaced;
      incremental.hits++;
      if (tool) {
        incremental.toolHits++;
        incremental.toolReusedChars += source.length;
      } else incremental.reusedChars += source.length;
      return cursor ? out + source.slice(cursor) : source;
    }
    incremental.misses++;
    if (pendingWeight >= 2 * 1024 * 1024 || pending.has(key)) return compute();
    const before = { ...toolPolicy }, nodes = visited, prior = { ...review };
    const count = kinds.reduce((n, k) => n + masked[k], 0);
    const previousIncomplete = incompleteCount;
    const converted = compute();
    if (incompleteCount !== previousIncomplete) return converted;
    const delta = kinds.reduce((n, k) => n + masked[k], 0) - count;
    const spans: ProjectionPlan['spans'] = [];
    // Reject non-local transforms (JSON reformatting, escapes, nested replacements).
    // Already projected cells may be reused only as no-ops, after the structural pass.
    if (delta || converted !== source) {
      if (source.includes('[[SEP_') || delta > 10000) return converted;
      let src = 0, dst = 0;
      for (const match of converted.matchAll(tokenPattern)) {
        const entry = values.get(match[0]);
        if (!entry || entry.mixed) return converted;
        const quote = entry.numeric ? 1 : 0;
        const stop = match.index! - quote;
        if (stop < dst || !source.startsWith(converted.slice(dst, stop), src)) return converted;
        src += stop - dst;
        if (!entry.raw.length || !source.startsWith(entry.raw, src)) return converted;
        dst = match.index! + match[0].length + quote;
        if (quote && (converted[stop] !== '"' || converted[dst - 1] !== '"')) return converted;
        spans.push({ start: src, length: entry.raw.length, kind: entry.kind, numeric: entry.numeric });
        src += entry.raw.length;
      }
      if (spans.length !== delta || source.slice(src) !== converted.slice(dst)) return converted;
    }
    const changes = totals();
    for (const kind of kinds) changes[kind] = review[kind] - prior[kind];
    pendingWeight += 1024 + 128 * spans.length;
    if (pendingWeight <= 2 * 1024 * 1024) pending.set(key, {
      spans, review: changes, visited: visited - nodes, tables: toolPolicy.tables - before.tables,
      sheets: toolPolicy.sheets - before.sheets, replaced: toolPolicy.replaced - before.replaced,
    });
    return converted;
  }
  // Only capabilities leave this scope. No serialized map or untrusted regex input.
  let allowance = 4 * 1024 * 1024;
  function recover(s: string, field?: string): string | number {
    if (!values.size || !/[\[［]/.test(s)) return s;
    let numeric: number | undefined;
    const text = s.replace(candidatePattern, (raw) => {
      const alias = normalizedAlias(raw);
      if (!alias.toUpperCase().startsWith(prefix)) return raw;
        const entry = values.get(alias) ?? lookupValues.get(alias) ?? (() => {
          const raw = lookup?.(alias)
          if (!raw || !alias.startsWith(prefix)) return undefined
          const kind = alias.slice(prefix.length).split('_', 1)[0]!.toLowerCase() as Kind
          if (!enabled.has(kind)) return undefined
          const imported = { kind, raw, numeric: false }
          lookupValues.set(alias, imported)
          return imported
        })();
        if (!entry) {
          restoration.unknown++;
          return raw;
        }
      // Assistant prose stays masked; tool arguments are restored separately.
      if (entry.kind === 'credential' && field === undefined) return raw;
      if (entry.raw.length > allowance) {
        restoration.limited++;
        return raw;
      }
      allowance -= entry.raw.length;
      if (raw === alias) restoration.exact++;
      else restoration.repaired++;
      // When both source forms used the same alias, the request no longer identifies a single JSON type.
      if (field !== undefined && s === raw && entry.numeric && !('mixed' in entry && entry.mixed) && Number.isSafeInteger(Number(entry.raw)))
        numeric = Number(entry.raw);
      return entry.raw;
    });
    return numeric ?? text;
  }
  function restoreText(s: string) {
    return String(recover(s));
  }
  function restoreField(field: string, s: string) {
    // Tool arguments are restored for local execution only. All fields are eligible,
    // including transport credentials; the model-facing copy is still masked upstream.
    return recover(s, field);
  }
  // A previous answer has been restored for display. Re-mask bare repeats only in assistant prose,
  // only when the same value is independently identified in this request. No historical lookup.
  function protectHistory(projected: Record<string, unknown>) {
    const known = new Map<string, Kind | null>();
    const repeatKinds = new Set<Kind>();
    for (const { kind, raw } of values.values()) {
      if (kind === 'address' || (extraKind(kind) && kind !== 'url' && kind !== 'email' && kind !== 'ip_address')) continue;
      if (extraKind(kind)) repeatKinds.add(kind);
      const k = fold(raw);
      known.set(k, known.has(k) && known.get(k) !== kind ? null : kind);
    }
    if (!known.size) return;
    const protect = (s: string) => {
      if (/^[\[{]/.test(s.trimStart()) || s.includes('```')) return s;
      let source = s;
      for (const { kind, pattern } of repeatPatterns) {
        if (!repeatKinds.has(kind)) continue;
        source = replace(source, pattern, (match, view) => {
          if (known.get(match[0]) !== kind) return;
          const start = match.index!;
          const prior = view.slice(Math.max(0, start - 48), start);
          const tail = view.slice(start + match[0].length, start + match[0].length + 24);
          if (businessContext.test(prior) || excludedExtraContext.test(prior) || extraContinuation.test(tail) ||
              /(?:公开|文档|示例|服务器|版本)[^。；;！？\r\n]{0,12}$/u.test(prior) ||
              (kind !== 'url' && insideUrl.test(view.slice(Math.max(0, start - 512), start)))) return;
          return { offset: 0, kind };
        });
      }
      const view = fold(source);
      let cursor = 0,
        out = '';
      for (const match of view.matchAll(
        /(?<![\dA-Za-z_.+-])(?:\+?86[ -]?|0086[ -]?)?\d(?:[ .\t-]?\d){9,32}[ .\t-]?[\dXx](?![\dA-Za-z_]|\.\d|\s*(?:元|万元|亿元|分|件|单))/g,
      )) {
        const kind = known.get(match[0]);
        if (!kind || extraKind(kind)) continue;
        const start = match.index!,
          end = start + match[0].length;
        const prior = view.slice(Math.max(0, start - 48), start);
        if (
          businessContext.test(prior) ||
          /(?:编码|条码|货号|型号|运单|仓库|商品|价格|数量|SKU|ID|code|ref|price|count|url)[\s:：=#-]*$/iu.test(
            prior,
          )
        )
          continue;
        const original = source.slice(start, end);
        const alias = token(kind, original);
        if (original === alias) continue;
        out += source.slice(cursor, start) + alias;
        cursor = end;
        if (
          review[kind] > 0 &&
          (kind === 'phone'
            ? match[0].match(mobile)
            : kind === 'identity'
              ? match[0].match(idNumber)
              : match[0].match(broadBankCandidate))
        )
          review[kind]--;
      }
      return cursor ? out + source.slice(cursor) : source;
    };
    for (const items of [projected.messages, projected.input]) {
      if (!Array.isArray(items)) continue;
      for (const msg of items) {
        if (msg?.role !== 'assistant') continue;
        if (typeof msg.content === 'string') msg.content = protect(msg.content);
        else if (Array.isArray(msg.content))
          for (const block of msg.content) {
            if ((block?.type === 'text' || block?.type === 'output_text') && typeof block.text === 'string')
              block.text = protect(block.text);
          }
      }
    }
  }
  function result(body: string, fallback = false) {
    if (!fallback && !incremental.retry && options && task) {
      try {
        for (const [key, plan] of pending) options.cache.set(task, key, plan);
      } catch {
        incremental.retry = true;
      }
    }
    pending.clear();
    if (fallback) values.clear();
    byValue.clear();
    literals.clear();
    context.key.fill(0);
    return {
      body,
      incremental,
      toolPolicy: fallback ? { ...toolPolicy, replaced: 0 } : toolPolicy,
      masked: fallback ? totals() : masked,
      review,
      partial: incompleteCount > 0 || fallback,
      fallback,
      auditValue: (alias: string) => values.get(alias)?.raw,
      restoreText,
      restoreField,
      mode: context.mode,
      restoration,
      tokenPrefix: values.size ? prefix : '',
      dispose: () => values.clear(),
    };
  }
  function replace(
    source: string,
    pattern: RegExp,
    decide: (m: RegExpMatchArray, view: string) => { offset: number; kind: Kind } | undefined,
  ) {
    const view = fold(source);
    let cursor = 0,
      out = '';
    for (const m of view.matchAll(pattern)) {
      if (m.index! < cursor) continue;
      const take = decide(m, view);
      if (!take) continue;
      const start = m.index! + take.offset;
      const end = m.index! + m[0].length;
      const stop = take.kind === 'address' ? addressEnd(view, end) : end;
      out += source.slice(cursor, start) + token(take.kind, source.slice(start, stop));
      cursor = stop;
    }
    return cursor ? out + source.slice(cursor) : source;
  }
  function prose(source: string, key: string, depth: number) {
    const trimmed = source.trim();
    // An already projected cell is an alias, not a malformed nested array.
    if (values.has(trimmed) || (normalizedToken.test(trimmed) && lookup?.(trimmed) !== undefined)) return source;
    if (/^(?:\{\s*(?:"|\})|\[\s*(?:\[|\{|"|\]|-?\d))/.test(trimmed)) {
      if (depth >= 4 || source.length > 2 * 1024 * 1024) {
        incompleteCount++;
        return source;
      }
      const previous = literals;
      try {
        const doc = parsePreservingNumbers(trimmed, nonce);
        literals = doc.literals;
        const hits = kinds.reduce((n, k) => n + masked[k], 0);
        const next = walk(doc.parsed, key, 0, depth + 1);
        return kinds.reduce((n, k) => n + masked[k], 0) !== hits ? doc.encode(next) : source;
      } catch {
        // Do not alter the grammar of malformed/truncated JSON or unquoted numeric fields.
        incompleteCount++;
        return source.replace(
          /("([^"\\\r\n]{1,80})"\s*:\s*)("(?:[^"\\]|\\.)*")/g,
          (all, head: string, field: string, quoted: string) => {
            const key = normalizedKey(field);
            if (genericAddressField.test(key) || !transportCredentialField.test(key) && !kinds.some((kind) => exactFields[kind].test(key))) return all;
            try {
              const value = JSON.parse(quoted);
              if (typeof value !== 'string' || /^[\[{]/.test(value.trim())) return all;
              const changed = walk(value, field, 0, depth + 1);
              return changed === value ? all : head + JSON.stringify(changed);
            } catch {
              return all;
            }
          },
        );
      } finally {
        literals = previous;
      }
    }
    if (depth < 4 && source.includes('```')) {
      const re = /(```(?:json)?[ \t]*\r?\n)([\s\S]*?)(\r?\n[ \t]*```)/gi;
      let cursor = 0,
        out = '';
      for (const block of source.matchAll(re)) {
        out += plain(source.slice(cursor, block.index)) + block[1] + prose(block[2], key, depth + 1) + block[3];
        cursor = block.index! + block[0].length;
      }
      if (cursor) return out + plain(source.slice(cursor));
    }
    return plain(source);
  }
  function databaseText(source: string): string {
    const cells = databaseTsvCells(source);
    if (!cells) {
      incompleteCount++;
      // No reliable column mapping: retain ordinary prose rules, without crossing visible separators.
      return source.split(/([\t\r\n]+)/).map((part, index) => index % 2 ? part : scan(part)).join('');
    }
    let cursor = 0, projected = '';
    for (const cell of cells) {
      if (isPrivacyBusinessField(cell.field)) continue;
      const value = maskField(cell.field, cell.value);
      const maskedCell = typeof value === 'string' ? scan(value) : cell.value;
      if (maskedCell === cell.value) continue;
      projected += source.slice(cursor, cell.sourceStart) + maskedCell;
      cursor = cell.sourceEnd;
    }
    return cursor ? projected + source.slice(cursor) : source;
  }
  function projectDatabaseResult(value: unknown, key: string, depth: number, embedded: number, inAddress: boolean): unknown {
    if (typeof value === 'string' && hasDatabaseTsvHeading(value)) return databaseText(value);
    if (Array.isArray(value) && value.some(part => {
      const block = asObject(part);
      return block && textBlockTypes.has(String(block.type)) && typeof block.text === 'string' && hasDatabaseTsvHeading(block.text);
    })) return value.map(part => {
      const block = asObject(part);
      return block && textBlockTypes.has(String(block.type)) && typeof block.text === 'string' && hasDatabaseTsvHeading(block.text)
        ? { ...block, text: databaseText(block.text) } : walk(part, key, depth + 2, embedded, inAddress);
    });
    return walk(value, key, depth + 1, embedded, inAddress);
  }
  function plain(source: string): string {
    const fields = sourceFields?.text === source ? sourceFields.fields : delimitedPrivacyFields(source, columnKey);
    if (fields.length) {
      let cursor = 0, projected = '';
      for (const { start, end, field } of fields) {
        if (start < cursor || end <= start || end > source.length) { incompleteCount++; continue; }
        const raw = source.slice(start, end);
        const value = maskField(field, raw);
        if (typeof value !== 'string' || value === raw) continue;
        projected += source.slice(cursor, start) + value;
        cursor = end;
      }
      if (cursor) source = projected + source.slice(cursor);
    }
    // Split only at hard clause boundaries; a fixed cut could bisect a phone or an address.
    if (source.length <= MAX_TEXT_LENGTH) return scan(source);
    let start = 0,
      out = '';
    const boundary = /[\n。；;！？]/g;
    while (start + MAX_TEXT_LENGTH < source.length) {
      boundary.lastIndex = start + MAX_TEXT_LENGTH;
      const next = boundary.exec(source);
      if (!next) break;
      out += scan(source.slice(start, next.index + 1));
      start = next.index + 1;
    }
    return out + scan(source.slice(start));
  }
  function scan(source: string) {
    // Explicit labels, not bare strings, authorize automatic masking of the additional kinds.
    let out = source;
    if (enabled.has('credential')) {
      let cursor = 0, safe = '';
      for (const [start, end] of credentialSpans(fold(source)).sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
        if (end <= cursor) continue;
        const left = Math.max(cursor, start);
        safe += source.slice(cursor, left) + token('credential', source.slice(left, end));
        cursor = end;
      }
      if (cursor) out = safe + source.slice(cursor);
    }
    if (/[:：=]|登记为|填写为|为|是|(?:邮箱|电子邮件地址)[ \t]+|\bemail[ \t]+/i.test(out)) for (const { kind, pattern } of extraProse) {
      out = replace(out, pattern, (m, view) => {
        const lead = view.slice(Math.max(0, m.index! - 32), m.index);
        const tail = view.slice(m.index! + m[0].length, m.index! + m[0].length + 24);
        if (excludedExtraContext.test(lead) || insideUrl.test(view.slice(Math.max(0, m.index! - 512), m.index!)) ||
            extraContinuation.test(tail) || !validExtra(kind, m[2])) return;
        return { offset: m[1].length, kind };
      });
    }
    if (!/[0-9０-９]/.test(out) && !/街道|大道|公路|路|街|巷|弄|小区|家园|公寓|花园|社区|村|号|栋|室|单元|层|房间|幢|座/.test(out)) return out;
    const preceding = (m: RegExpMatchArray, view: string) => view.slice(Math.max(0, m.index! - 35), m.index);
    const notBusiness = (m: RegExpMatchArray, view: string) => !businessContext.test(preceding(m, view));
    const typed = (kind: Kind) => (m: RegExpMatchArray, view: string) => {
      const before = preceding(m, view);
      if (/(?:并非|不是|而非|非|疑似|可能是|或是|或|\/|\bnot[ \t]+)[ \t]*$/iu.test(before)) return;
      return { offset: m[1].length, kind };
    };
    out = replace(out, bankLabel, typed('bank'));
    out = replace(out, explicitIdentity, typed('identity'));
    out = replace(out, labeledMobile, typed('phone'));
    out = replace(out, leftContactNumber, (m, view) => {
      const following = view.slice(m.index! + m[0].length, m.index! + m[0].length + 32);
      if (!notBusiness(m, view) || /^[ \t，,；;（(]*(?:(?:这|它)?是[ \t]*)?(?:订单|工单|运单|快递|交易|发票|商品|会员)(?:号|编号|流水号)/u.test(following)) return;
      return typed('phone')(m, view);
    });
    const publicLocation = (m: RegExpMatchArray, view: string) =>
      publicAddressContext.test(view.slice(Math.max(0, m.index! - 34), m.index));
    if (maskAddress) out = replace(out, labeledAddress, (m, view) => publicLocation(m, view)
      ? undefined : { offset: m[1].length + m[2].length, kind: 'address' });
    // Unlabeled text needs both an address cue and evidence of street-level detail.
    const addressLead = (part: string) =>
      /^(?:.*?(?:登记地点是|地址为|位于|送往|寄往|送到|发往|发至))/.exec(part)?.[0] ?? '';
    if (maskAddress && hasBuilding.test(fold(out)) && /登记地点是|地址为|位于|送往|寄往|送到|发往|发至/.test(out))
      out = replace(out, numberedAddress, (m, view) => {
        const lead = addressLead(m[2]);
        if (!lead || publicLocation(m, view) || publicAddressContext.test(lead) ||
            /^[ \t]*(?:公司|门店|企业|仓库|商铺|工厂|展厅|园区|网点|自提点|营业厅)/.test(m[2].slice(lead.length))) return;
        if (!/送往|寄往|送到|发往|发至/.test(lead) && !/家|本人|客户|住户|收件人|收货人/.test(lead)) return;
        return { offset: m[1].length + lead.length, kind: 'address' };
      });
    flagCandidates(fold(out), notBusiness);
    return out;
  }
  function flagCandidates(view: string, notBusiness: (match: RegExpMatchArray, text: string) => boolean) {
    for (const m of view.matchAll(numericCandidate)) {
      if (!notBusiness(m, view) || /^[ \t]*(?:万元|亿元|元|分(?:钱|人民币)|件|单)/.test(view.slice(m.index! + m[0].length, m.index! + m[0].length + 12))) continue;
      const compact = m[0].replace(/[. \t-]/g, '');
      if (/^(?:(?:\+?86|0086))?1[3-9]\d{9}$/.test(compact)) review.phone++;
      else {
        if (/^\d{17}[\dXx]$/.test(compact)) review.identity++;
        if (/^\d{8,34}$/.test(compact)) review.bank++;
      }
    }
    if (hasBuilding.test(view) && /街|道|路|巷|弄|区|园|寓|村/.test(view))
      for (const _m of view.matchAll(numberedAddress)) review.address++;
  }
  function walkBlocks(items: unknown[], key: string, depth: number, embedded: number, inAddress: boolean) {
    const output: unknown[] = [];
    const textBlock = (item: unknown): item is { type: string; text: string } => {
      const b = item as { type?: unknown; text?: unknown };
      return Boolean(
        b &&
        typeof b.text === 'string' &&
        (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text') &&
        !/^[\[{]/.test(b.text.trimStart()),
      );
    };
    for (let i = 0; i < items.length;) {
      const first = items[i];
      if (!textBlock(first)) {
        output.push(walk(first, key, depth + 1, embedded, inAddress));
        i++;
        continue;
      }
      const blocks = [first];
      let j = i + 1;
      while (j < items.length) {
        const b = items[j];
        if (!textBlock(b) || b.type !== first.type) break;
        blocks.push(b);
        j++;
      }
      if (blocks.length === 1) {
        output.push(walk(first, key, depth + 1, embedded, inAddress));
        i++;
        continue;
      }
      const joined = blocks.map((b) => b.text).join('');
      const standalone = i === 0 && j === items.length && standaloneAddressSlot(key, depth, embedded);
      const converted = embedded === 0
        ? reuse(joined, ['joined', key, first.type, depth, inAddress, standalone], false,
          () => (standalone ? plainUserAddress(joined) : undefined) ?? plain(joined))
        : plain(joined);
      // Keep each non-sensitive span in its original block. A split entity belongs to its first block.
      const parts = blocks.map(() => '');
      let pos = 0,
        which = 0,
        end = blocks[0].text.length;
      function advance(length: number, copy: boolean) {
        while (length > 0) {
          while (pos >= end && which + 1 < blocks.length) end += blocks[++which].text.length;
          const n = Math.min(length, end - pos);
          if (n <= 0) break;
          if (copy) parts[which] += joined.slice(pos, pos + n);
          length -= n;
          pos += n;
        }
      }
      let cursor = 0;
      for (const match of converted.matchAll(tokenPattern)) {
        const v = values.get(match[0]);
        if (!v) continue;
        // A replayed alias in the original text is not a new replacement span.
        const start = pos + match.index! - cursor;
        if (joined.slice(start, start + v.raw.length) !== v.raw) continue;
        advance(match.index! - cursor, true);
        while (pos >= end && which + 1 < blocks.length) end += blocks[++which].text.length;
        parts[which] += match[0];
        advance(v.raw.length, false);
        cursor = match.index! + match[0].length;
      }
      advance(joined.length - pos, true);
      blocks.forEach((block, k) => {
        const { text, ...rest } = block;
        const extra = walk(rest, key, depth + 1, embedded, inAddress) as Record<string, unknown>;
        output.push({ ...extra, text: parts[k] });
      });
      i = j;
    }
    return output;
  }
  // Only exact, host-owned paragraphs are exempt. Adjacent runtime sections still go through rules.
  function scanSystemText(text: string, key: string): string {
    let cursor = 0, output = '';
    const ranges: Array<[number, number]> = [];
    for (const section of staticPromptSections ?? []) {
      if (!section) continue;
      for (let start = text.indexOf(section); start >= 0; start = text.indexOf(section, start + section.length)) {
        const end = start + section.length;
        if ((start === 0 || text.slice(start - 2, start) === '\n\n') &&
            (end === text.length || text.slice(end, end + 2) === '\n\n')) ranges.push([start, end]);
      }
    }
    if (!ranges.length) return walk(text, key, 2) as string;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
      if (start < cursor) continue;
      output += (walk(text.slice(cursor, start), key, 2) as string) + text.slice(start, end);
      cursor = end;
    }
    return output + (walk(text.slice(cursor), key, 2) as string);
  }
  function walkSystem(value: unknown, key: string): unknown {
    if (typeof value === 'string') return scanSystemText(value, key);
    if (!Array.isArray(value)) return walk(value, key, 2);
    return value.map(part => {
      const block = asObject(part);
      return block?.type === 'text' && typeof block.text === 'string'
        ? { ...block, text: scanSystemText(block.text, 'text') } : walk(part, key, 3);
    });
  }
  function credentialScalar(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(credentialScalar);
    if (!enabled.has('credential') || typeof value !== 'string' && typeof value !== 'number') return value;
    const literal = typeof value === 'string' ? literals.get(value) : undefined;
    const raw = literal ?? String(value);
    if (!raw.trim() || credentialPlaceholder.test(raw.trim())) return value;
    return token('credential', raw, literal !== undefined || typeof value === 'number');
  }
  // Structured inputs carry a field and the location at which to replace its value.
  // This uses the same typed rules and aliases as ordinary JSON fields.
  function maskField(field: string, value: unknown): unknown {
    if (typeof value !== 'string' && typeof value !== 'number') return value;
    const key = columnKey(field);
    if (!key) return value;
    if (transportCredentialField.test(key) || exactFields.credential.test(key)) return credentialScalar(value);
    const kind = kinds.find(candidate => exactFields[candidate].test(key));
    if (!kind || !enabled.has(kind)) return value;
    const literal = typeof value === 'string' ? literals.get(value) : undefined;
    const raw = literal ?? String(value), clean = fold(raw).trim();
    if (!clean || values.has(clean)) return value;
    if (kind === 'address') {
      if (!maskAddress || typeof value !== 'string' || literal !== undefined) return value;
      const view = fold(value);
      const region = addressRegionHead.exec(view)![0].length;
      if (!view.slice(region).trim() || !hasBuilding.test(view.slice(region))) return value;
      return value.slice(0, region) + token(kind, value.slice(region));
    }
    if (extraKind(kind) ? !validExtra(kind, clean) : !/^[+0-9Xx. \t-]{8,70}$/.test(clean)) return value;
    return walk(value, key);
  }
  function walk(value: unknown, key = '', depth = 0, embedded = 0, inAddress = false, standaloneText = false): unknown {
    if (++visited > 100_000 || depth > 48) {
      incompleteCount++;
      return value;
    }
    const k = normalizedKey(key);
    if (!embedded && depth <= 2 && /^(?:metadata|toolchoice|responseformat|textformat|imageurl|inputaudio)$/.test(k)) return value;
    const kind = kinds.find((c) => exactFields[c].test(k));
    if (enabled.has('credential')) {
      if (transportCredentialField.test(k) && (typeof value === 'string' || typeof value === 'number')) return credentialScalar(value);
      if (kind === 'credential' && (typeof value === 'string' || typeof value === 'number')) return credentialScalar(value);
      if (transportCredentialField.test(k) && Array.isArray(value) && !cookieContainer.test(k)) return credentialScalar(value);
      if (cookieContainer.test(k) && value && typeof value === 'object') {
        const cookie = (entry: unknown): unknown => {
          if (Array.isArray(entry)) return entry.map(cookie);
          const record = asObject(entry);
          if (!record) return credentialScalar(entry);
          if (typeof record.name === 'string' && Object.hasOwn(record, 'value')) return { ...record, value: credentialScalar(record.value) };
          return Object.fromEntries(Object.entries(record).map(([name, item]) => [name, credentialScalar(item)]));
        };
        return cookie(value);
      }
      if (headerContainer.test(k) && Array.isArray(value)) return value.map(entry => {
        if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && credentialHeaderName.test(entry[0]))
          return [entry[0], credentialScalar(entry[1])];
        const header = asObject(entry);
        if (typeof header?.name === 'string' && credentialHeaderName.test(header.name) && Object.hasOwn(header, 'value'))
          return { ...header, value: credentialScalar(header.value) };
        return walk(entry, '', depth + 1, embedded, inAddress);
      });
    }
    if (typeof value === 'string' || typeof value === 'number') {
      const literal = typeof value === 'string' ? literals.get(value) : undefined;
      const numeric = typeof value === 'number' || literal !== undefined;
      const standalone = standaloneText || standaloneAddressSlot(k, depth, embedded);
      if (task && typeof value === 'string' && !numeric && !kind && !embedded && !inAddress &&
          ['content', 'text', 'input', 'output', 'system', 'instructions', 'arguments'].includes(k) &&
          !value.includes('\\u') && !value.includes('\\[') &&
          (!value.includes('[[SEP_') || !value.replace(tokenPattern, (alias) => values.has(alias) ? '' : alias).includes('[[SEP_'))) {
        return reuse(value, ['prose', key, depth, standalone], false,
          () => (standalone ? plainUserAddress(value) : undefined) ?? prose(value, key, embedded));
      }
      if (standalone && typeof value === 'string' && !numeric) {
        const address = plainUserAddress(value);
        if (address !== undefined) return address;
      }
      const text = literal ?? String(value),
        view = fold(text).trim();
      if (maskAddress && inAddress && addressPart.test(k) && view) {
        const alias = token('address', text, numeric);
        return alias === text ? value : alias;
      }
      if (kind && extraKind(kind) && (!numeric || kind === 'account' && /^\d+$/.test(view)) && validExtra(kind, view)) {
        return token(kind, text, numeric);
      }
      if (maskAddress && kind === 'address' && !numeric) {
        const addressView = fold(text);
        const found = structuredAddress.exec(addressView);
        if (found) {
          const start = found[1].length, end = addressEnd(addressView, found[0].length);
          return text.slice(0, start) + token('address', text.slice(start, end)) + plain(text.slice(end));
        }
        return prose(text, key, embedded);
      }
      if (
        kind && (!numeric || /^\d+$/.test(view)) &&
        (numberOnly.test(view) || (kind === 'bank' && !numeric && /^\d(?:[. \t-]?\d){7,33}$/.test(view)))
      ) {
        const compact = view.replace(/[. \t-]/g, '');
        if (
          (kind === 'bank' && /^\d{8,34}$/.test(compact)) ||
          (kind === 'identity' && /^\d{17}[\dXx]$/.test(compact)) ||
          (kind === 'phone' && /^(?:(?:\+?86|0086))?1[3-9]\d{9}$/.test(compact))
        ) {
          const alias = token(kind, text, numeric);
          return alias === text ? value : alias;
        }
      }
      if (!kind && k.endsWith('account')) {
        // Observe unfamiliar account fields, including protected numeric literals. Do not rewrite them.
        flagCandidates(view, () => true);
        return value;
      }
      if (typeof value === 'string' && !numeric && !keep.test(k)) return prose(value, key, embedded);
      return value;
    }
    if (Array.isArray(value))
      return ['content', 'input', 'system'].includes(k) && value.length > 1
        ? walkBlocks(value, key, depth, embedded, inAddress)
        : value.map((item) => walk(item, key, depth + 1, embedded, inAddress,
          value.length === 1 && standaloneAddressSlot(k, depth, embedded)));
    if (value && typeof value === 'object') {
      // Keep the original schema/media exclusions, including inside embedded JSON.
      if (/^(?:tools|functions|toolchoice|responseformat|textformat|imageurl|inputaudio|file|metadata)$/.test(k)) return value;
      let record = value as Record<string, unknown>;
      // A columns/rows contract carries its own semantics, irrespective of tool name.
      const columns = asList(record.columns), rows = asList(record.rows);
      if (columns.length && columns.length <= 256 && rows.length && rows.length * columns.length <= 20_000) {
        const labels = columns.map(column => typeof column === 'string' ? column : asObject(column)?.name);
        if (labels.every(label => typeof label === 'string' && label.trim() && label.length <= 80) &&
            new Set((labels as string[]).map(label => normalizedKey(label.trim()))).size === labels.length &&
            rows.every(row => Array.isArray(row) && row.length === columns.length && row.every(cell => cell == null || ['number', 'string', 'boolean'].includes(typeof cell)))) {
          const fields = (labels as string[]).map(columnKey);
          if (fields.some(Boolean)) record = { ...record, rows: (rows as unknown[][]).map(row =>
            row.map((cell, index) => fields[index] ? maskField(fields[index]!, cell) : cell)) };
        }
      }
      const exemptResult = !embedded && exemptResults?.has(record);
      const envelope = !embedded && ((depth <= 1 && (group === 'messages' || group === 'input')) ||
        (depth <= 3 && k === 'content'));
      if (!maskTools && envelope && (record.role === 'tool' || record.role === 'function' ||
        record.type === 'function_call' || record.type === 'function_call_output' ||
        record.type === 'tool_use' || record.type === 'tool_result')) return value;
      // Model-generated opaque reasoning can be signed; never rewrite its bytes.
      if (envelope && (record.type === 'thinking' || record.type === 'redacted_thinking' || record.type === 'reasoning')) {
        // Excluded from replacement, not a guarantee that opaque reasoning contains no personal data.
        incompleteCount++;
        return value;
      }
      if (
        typeof record.type === 'string' &&
        /^(?:image|image_url|input_image|audio|input_audio|video|input_video|file|input_file|redacted_thinking)$/.test(
          record.type,
        )
      ) {
        incompleteCount++;
        return value;
      }
      const parent = role;
      if (!embedded && depth === 1 && task) role = JSON.stringify([record.role, record.type, record.tool_call_id, record.call_id]);
      try {
        return Object.fromEntries(
          Object.entries(record).map(([field, item]) => [
            field,
            (exemptResult && (field === 'output' || field === 'content')) ||
            (!maskTools && envelope && record.role === 'assistant' && /^(?:toolcalls|functioncall)$/.test(normalizedKey(field)))
              ? item : databaseQueries.has(record) && (field === 'output' || field === 'content')
              ? projectDatabaseResult(item, field, depth, embedded, inAddress)
              : envelope && record.role === 'assistant' && /^(?:reasoning|reasoningcontent|reasoningdetails|thinking|signature)$/.test(normalizedKey(field))
              ? (item ? (incompleteCount++, item) : item)
              : staticPromptSections?.length && !embedded && depth === 1 && (group === 'input' || group === 'messages') &&
                (record.role === 'system' || record.role === 'developer') && field === 'content'
                ? walkSystem(item, field) : walk(item, field, depth + 1, embedded, inAddress || kind === 'address',
                standaloneText && field === 'text' && (record.type === 'input_text' || record.type === 'text')),
          ]),
        );
      } finally {
        role = parent;
      }
    }
    return value;
  }
  try {
    const doc = parsePreservingNumbers(original, nonce);
    const parsed = doc.parsed;
    literals = doc.literals;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result(original, true);
    if (maskTools) exemptResults = exemptToolResults(parsed as ToolObject, databaseQueries);
    if (options && context.mode !== 'request') {
      task = createHmac('sha256', context.key).update('projection-task-v1').digest('hex');
      incremental.enabled = true;
    }
    // Tool policies are applied only to this newly parsed copy. The ordinary walk still runs,
    // including on unknown tools and unsupported layouts. Never broaden reverse permissions.
    let toolBudget = 4 * 1024 * 1024;
    const missed = () => {
      incompleteCount++;
      toolPolicy.unsupported++;
    };
    if (maskTools) applyToolPolicies(
      parsed as ToolObject,
      toolPolicy,
      (key, value) => {
        if (visited >= 50000) { missed(); return value; }
        const before = kinds.reduce((count, kind) => count + masked[kind], 0);
        const projected = maskField(key, value);
        toolPolicy.replaced += kinds.reduce((count, kind) => count + masked[kind], 0) - before;
        return projected;
      },
      (owner, field, edit, binding) => {
        const source = owner[field];
        if (typeof source !== 'string') {
          const data = asObject(source);
          if (data) edit(data);
          else missed();
          return;
        }
        if (source.length > 2 * 1024 * 1024 || (toolBudget -= source.length) < 0 || !/^\s*\{/.test(source)) {
          missed();
          return;
        }
        const transform = () => {
          const previous = literals, hits = toolPolicy.replaced;
          try {
            const inner = parsePreservingNumbers(source, nonce);
            const data = asObject(inner.parsed);
            if (!data) {
              missed();
              return source;
            }
            literals = inner.literals;
            edit(data);
            return toolPolicy.replaced !== hits ? inner.encode(data) : source;
          } catch {
            missed();
            return source;
          } finally {
            literals = previous;
          }
        };
        owner[field] = binding && task ? reuse(source, [field, ...binding], true, transform) : transform();
      },
      () => {
        incompleteCount++;
      },
      fieldLookup,
    );
    // Structural lookups have a separate budget; don't consume the baseline walk's node allowance.
    visited = 0;
    const payloadFields = new Set(['messages', 'input', 'instructions', 'system']);
    const projected = Object.fromEntries(
      Object.entries(parsed).map(([key, value]) => {
        if (payloadFields.has(key)) {
          group = key;
          return [key, staticPromptSections?.length && (key === 'instructions' || key === 'system')
            ? walkSystem(value, key) : walk(value, key)];
        }
        // Known protocol controls are not conversation text; unknown extensions remain observe-only.
        if (/^(?:model|stream|streamoptions|tools|functions|toolchoice|functioncall|responseformat|text|metadata|reasoning|thinking|user|temperature|topp|topk|maxtokens|maxcompletiontokens|maxoutputtokens|previousresponseid|store|paralleltoolcalls|include|service tier|servicetier)$/.test(normalizedKey(key)))
          return [key, value];
        if (
          (value && typeof value === 'object') ||
          (typeof value === 'string' && !keep.test(normalizedKey(key)))
        ) {
          const text = typeof value === 'string' ? value : JSON.stringify(value);
          if (text.length > MAX_TEXT_LENGTH) incompleteCount++;
          const sample = fold(text.slice(0, MAX_TEXT_LENGTH));
          if (sample.match(mobile)) review.phone++;
          if (sample.match(idNumber)) review.identity++;
          if (sample.match(broadBankCandidate)) review.bank++;
          if (hasBuilding.test(sample) && sample.match(numberedAddress)) review.address++;
        }
        return [key, value];
      }),
    );
    if (smart) visitClientPrivacyText(projected, (text, _source, leaf) => {
      const { input, rules } = originalForMerge(text, alias => values.get(alias));
      const candidates = smart(input, leaf);
      if (!candidates?.length) return text;
      const edits = resolvePrivacyEdits(input, rules, candidates, enabled, maskAddress,
        ({ kind }, raw) => token(kind, raw), (kind, count) => { masked[kind] -= count; },
        sourceFields?.text === input ? sourceFields.fields : undefined);
      if (!edits.length) return text;
      let cursor = 0, maskedText = '';
      for (const { start, end, alias } of edits.sort((a, b) => a.start - b.start)) {
        maskedText += input.slice(cursor, start) + alias;
        cursor = end;
      }
      return maskedText + input.slice(cursor);
    }, maskTools);
    if (values.size) protectHistory(projected);
    const body = values.size ? doc.encode(projected) : original;
    if (lookup) for (const match of body.matchAll(tokenPattern)) {
      const alias = match[0], kind = match[1].toLowerCase() as Kind;
      if (values.has(alias) || !enabled.has(kind)) continue;
      const raw = lookup(alias);
      if (raw) values.set(alias, { kind, raw, numeric: false });
    }
    return result(body);
  } catch {
    return result(original, true);
  }
}
