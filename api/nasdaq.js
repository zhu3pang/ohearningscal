import { writeFileSync, existsSync, mkdirSync } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import dotenv from 'dotenv';
dotenv.config();

const execFileAsync = promisify(execFile);

const REQUEST_TIMEOUT_MS = 20000;
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 2000;
const MIN_DELAY_MS = 500;
const MAX_JITTER_MS = 500;
const MAX_CONSECUTIVE_FAILURES = 5;

const NASDAQ_API_BASE = (process.env.NASDAQ_API_BASE || '').trim().replace(/\/+$/, '') || 'https://api.nasdaq.com';
const NASDAQ_PROXY_URL = (process.env.NASDAQ_PROXY_URL || process.env.HTTPS_PROXY || process.env.https_proxy || '').trim();

const DEFAULT_HEADERS = {
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'en-US,en;q=0.9',
    'origin': 'https://www.nasdaq.com',
    'referer': 'https://www.nasdaq.com/',
    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-site',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// 日期 + 1 天
function addOneDay(date, days = 1) {
    const newDate = new Date(date);
    newDate.setDate(newDate.getDate() + days);
    return newDate.toISOString().split('T')[0];
}

// 日期 -1 天
function minusOneDay(date, days = 1) {
    const newDate = new Date(date);
    newDate.setDate(newDate.getDate() - days);
    return newDate.toISOString().split('T')[0];
}

function getToday() {
    return new Date().toISOString().split('T')[0];
}

// 日期转换
function extractDateSimple(dateString) {
    const match = dateString?.match(/(\w+) (\d+), (\d+)/);
    if (!match) {
        throw new Error(`Unexpected asOf date format: ${dateString}`);
    }
    const [, month, day, year] = match;

    // 使用月份简写到月份数字的映射表
    const monthMapping = {
        Jan: "01",
        Feb: "02",
        Mar: "03",
        Apr: "04",
        May: "05",
        Jun: "06",
        Jul: "07",
        Aug: "08",
        Sep: "09",
        Oct: "10",
        Nov: "11",
        Dec: "12",
    };

    const mappedMonth = monthMapping[month];
    if (!mappedMonth) {
        throw new Error(`Unexpected asOf month: ${month}`);
    }

    // 补全一位数日期和月份
    const paddedDay = day.length === 1 ? `0${day}` : day;
    const paddedMonth = mappedMonth.length === 1 ? `0${mappedMonth}` : mappedMonth;

    return `${year}-${paddedMonth}-${paddedDay}`;
}

async function fetchJsonWithCurl(url, timeoutMs) {
    const args = [
        '--silent',
        '--show-error',
        '--compressed',
        '--connect-timeout', '10',
        '--max-time', String(Math.ceil(timeoutMs / 1000)),
        '-w', '\n%{http_code}',
    ];

    if (url.startsWith('https://')) {
        args.push('--http2');
    }

    if (NASDAQ_PROXY_URL) {
        args.push('--proxy', NASDAQ_PROXY_URL);
    }

    for (const [key, value] of Object.entries(DEFAULT_HEADERS)) {
        args.push('-H', `${key}: ${value}`);
    }

    args.push(url);

    const { stdout } = await execFileAsync('curl', args, {
        timeout: timeoutMs + 3000,
        maxBuffer: 10 * 1024 * 1024,
    });

    const lastNewline = stdout.lastIndexOf('\n');
    const body = lastNewline === -1 ? '' : stdout.slice(0, lastNewline);
    const statusLine = lastNewline === -1 ? stdout : stdout.slice(lastNewline + 1);
    const status = Number(statusLine.trim());

    if (!Number.isFinite(status) || status < 200 || status >= 300) {
        throw new Error(`HTTP ${status}: ${body.slice(0, 200)}`);
    }

    return JSON.parse(body);
}

async function fetchJsonWithFetch(url, timeoutMs) {
    const res = await fetch(url, {
        method: 'GET',
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    return await res.json();
}

async function fetchJson(url, timeoutMs = REQUEST_TIMEOUT_MS) {
    try {
        return await fetchJsonWithCurl(url, timeoutMs);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return await fetchJsonWithFetch(url, timeoutMs);
        }
        throw error;
    }
}

// 从纳斯达克获取某一天的财报日历
async function fetchEarningsData(date) {
    const url = `${NASDAQ_API_BASE}/api/calendar/earnings?date=${date}`;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            if (attempt > 1) {
                console.log(`fetching date ${date} (attempt ${attempt}/${MAX_RETRIES})`);
            } else {
                console.log('fetching date', date);
            }

            const data = await fetchJson(url);
            if (!data?.data?.asOf) {
                throw new Error('Invalid response structure from Nasdaq API');
            }

            const _date = extractDateSimple(data.data.asOf);
            const _data = data.data.rows;

            return {
                date: _date,
                data: _data,
            };
        } catch (error) {
            console.warn(`Failed to fetch ${date} (attempt ${attempt}/${MAX_RETRIES}): ${error.message}`);
            if (attempt < MAX_RETRIES) {
                const retryDelay = BASE_RETRY_DELAY_MS * attempt + Math.floor(Math.random() * 1000);
                await sleep(retryDelay);
            } else {
                throw error;
            }
        }
    }
}

// 获取财报日历数据
async function fetchEarningsCalendarData(date = getToday()) {
    try {
        const beforeDays = 1;
        const afterDays = 31;

        // 将日期重置为 beforeDays 天前，默认重新获取前一天的数据
        const newDate = minusOneDay(date, beforeDays);

        // 获取数据，默认获取后 30 天的数据
        await getAfterDatas(newDate, afterDays);
        return;
    } catch (error) {
        console.error('Failed to fetch earnings calendar:', error);
        throw error;
    }
}

// 获取并保存
async function getAfterDatas(plusDate, days) {
    let successCount = 0;
    const failedDates = [];
    let consecutiveFailures = 0;

    for (let i = 0; i < days; i++) {
        try {
            const data = await fetchEarningsData(plusDate);
            saveData(plusDate, data);
            successCount++;
            consecutiveFailures = 0;
        } catch (error) {
            failedDates.push(plusDate);
            consecutiveFailures++;
            console.error(`Skipping date ${plusDate}: ${error.message}`);

            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                throw new Error(
                    `Aborted after ${consecutiveFailures} consecutive failures (last date: ${plusDate}). Nasdaq may be blocking this IP; consider configuring NASDAQ_PROXY_URL or NASDAQ_API_BASE.`
                );
            }
        }

        plusDate = addOneDay(plusDate);
        if (i < days - 1) {
            await sleep(MIN_DELAY_MS + Math.floor(Math.random() * MAX_JITTER_MS));
        }
    }

    console.log(`${successCount}/${days} days fetched and saved; failed: ${failedDates.length}`);
    if (successCount === 0) {
        throw new Error('Failed to fetch earnings calendar data for all requested dates.');
    }
}

// 保存数据到本地
function saveData(date, data) {
    // 从 date 里面提取年月日
    const dateParts = date.split('-').map(Number);
    const year = dateParts[0];
    const month = dateParts[1].toString().padStart(2, '0');

    // 保存文件
    const dir = `./storedData/${year}/${month}`;
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
    }

    // 保存数据
    if (date) {
        writeFileSync(`./storedData/${year}/${month}/${date}.json`, JSON.stringify(data, null, 2));
        console.log('Data saved to', `./storedData/${year}/${month}/${date}.json`);
    }

    return;
}

export { fetchEarningsCalendarData, fetchEarningsData };
