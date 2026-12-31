// m64 header information source: http://tasvideos.org/EmulatorResources/Mupen/M64.html

const fs = require('node:fs')
const users = require('./users.js')
const save = require('./save.js')
const roms = require('./roms.js')
const cp = require('node:child_process')
const process = require('node:process')
const request = require('request')
const path = require('node:path')
const rgbcolor = require('rgb-color')
const { default: Eris } = require('eris')

// The following are used for the encoding command
// They will need to be manually set before running an instance of the bot
// Make sure that the manage bad roms (etc.) settings in Mupen are disabled so that romhacks can be run from commandline

// these values are loaded from /saves/m64.json (don't edit them here)
var MUPEN_PATH = 'C:\\...'
let LUA_SCRIPTS = []
let LUA_TIMEOUT_PATH = []
var GAME_PATH = 'C:\\...' // all games will be run with GAME_PATH + game + .z64 (hardcoded J to run with .n64)
var KNOWN_CRC = {}
var MUPEN_USES_FFMPEG = false

var EncodingQueue = [] // {st url, m64 url, filename, discord channel id, user id}

const SM64_USA_CRC = "1666853887"
const SM64_JP_CRC = "1319779598"
const GHOST_CRCS = [SM64_USA_CRC, SM64_JP_CRC] // versions that ghosts can be played back on

// Note: the lua script needs to have a built in failsafe. Sample code:
/*
local f = io.open("maxtimelimit.txt")
local MAX_WAIT_TIME = f:read("*n")
local timer = 0
local last_frame = -1

function autoexit()
    if emu.samplecount() ~= last_frame then
        timer = timer + 1
    end
    last_frame = emu.samplecount()
    if timer == MAX_WAIT_TIME then
        f = io.open("TLE.txt", "w")
        io.close(f)
        os.exit()
    end
end

emu.atinput(autoexit)
*/

const BitField = 0
const UInt = 1
const Integer = 2 // little endian
const AsciiString = 3
const UTFString = 4
const Bytes = 5

// m64 header information source: http://tasvideos.org/EmulatorResources/Mupen/M64.html
// each entry is offset: [type, byte size, description]
const HEADER = {
    0x000: [Bytes, 4, 'Signature: 4D 36 34 1A "M64\\x1A'],
    0x004: [Integer, 4, 'Version number (3)'],
    0x008: [Integer, 4, 'Movie UID (recording epoch time)'],
    0x00c: [UInt, 4, 'Number of VIs'],
    0x010: [UInt, 4, 'Rerecord count'],
    0x014: [UInt, 1, 'VIs per second'],
    0x015: [UInt, 1, 'Number of controllers'],
    //0x016: [UInt, 2, `Reserved (0)`],
    0x018: [Integer, 4, 'number of input samples for any controller'],
    0x01c: [
        UInt,
        2,
        'Movie start type (from snapshot is 1, from power-on is 2)',
    ],
    0x01e: [UInt, 2, 'Reserved (0)'],
    0x020: [
        BitField,
        4,
        'Controllers (from least to most significant, the bits are for controllers 1-4: present, has mempack, has rumblepak)',
    ],
    //0x024: [UInt, 160, `Reserved (0)`],
    0x0c4: [
        AsciiString,
        32,
        'internal name of ROM used when recording (directly from ROM)',
    ],
    0x0e4: [UInt, 4, 'ROM CRC32'],
    0x0e8: [UInt, 2, 'ROM country code'],
    //0x0EA: [UInt, 56 `Reserved (0)`],
    0x122: [AsciiString, 64, 'Video plugin used when recording'],
    0x162: [AsciiString, 64, 'Sound plugin used when recording'],
    0x1a2: [AsciiString, 64, 'Input plugin used when recording'],
    0x1e2: [AsciiString, 64, 'RSP plugin used when recording'],
    0x222: [UTFString, 222, 'Movie author (UTF-8)'],
    0x300: [UTFString, 256, 'Movie description (UTF-8)'],
}

// ===============
// Buffer Handling
// ===============

// intToLittleEndian(int, int)
// returns a buffer containing the base 10 int in little endian form
// Ex: intToLittleEndian(7435, 4) => <0b 1d 00 00>
function intToLittleEndian(int, byteLength) {
    var hex = int.toString(16).toUpperCase() // convert to hex
    while (hex.length < 2 * byteLength) hex = `0${hex}` // fill the size
    var bytes = hex.match(/.{2}/g) // split into pairs
    var reverse = []
    bytes.forEach((byte) => reverse.unshift(`0x${byte}`)) // reverse order
    return Buffer.from(reverse) // convert to buffer
}

// littleEndianToInt(Buffer)
// converts a buffer in little endian to an int in base 10
// Ex: littleEndianToInt(<0b 1d 00 00>) => 7435
function littleEndianToInt(buffer) {
    var hex = ''
    var array = [...buffer]
    array.forEach((byte) => {
        byte = byte.toString(16).toUpperCase() // force hex
        if (byte.toString().length < 2) {
            hex = `0${byte}${hex}`
        } else {
            hex = byte + hex
        }
    })
    return parseInt(hex, 16)
}

// bufferToString(Buffer)
// converts a buffer to a string and removes trailing zeros
function bufferToString(buffer, encoding = 'utf8') {
    while (
        Buffer.byteLength(buffer) > 0 &&
        buffer[Buffer.byteLength(buffer) - 1] == 0
    ) {
        buffer = buffer.subarray(0, Buffer.byteLength(buffer) - 1)
    }
    return buffer.toString(encoding)
}

// bufferToStringLiteral(Buffer)
// displays a buffer as a string
// Ex: bufferToStringLiteral(<58 61 6E 64 65 72>) => "58 61 6E 64 65 72"
function bufferToStringLiteral(buffer) {
    var result = ''
    var array = [...buffer]
    array.forEach((byte) => {
        byte = byte.toString(16).toUpperCase() // force hex
        result += `${byte.padStart(2, '0')} `
    })
    return result.substring(0, result.length - 1)
}

// bufferInsert(Buffer, int, int, Buffer)
// inclusive lower bound, exclusive upper bound
// Ex: bufferInsert(<00 01 02 03 04>, 2, 4, <06, 09>) => <00, 01, 06, 09, 04>
function bufferInsert(buffer, start, end, insert) {
    return Buffer.concat([
        buffer.subarray(0, start),
        insert,
        buffer.subarray(end, Buffer.byteLength(buffer)),
    ])
}

// stringLiteralToBuffer(string, size)
// Converts the string to a buffer
// pads the right with 0 to fill size
// Any non-hex characters are set to F
// Ex: stringLiteralToBuffer("ABG21", 8) => <AB F2 10 00>
function stringLiteralToBuffer(str, size) {
    str = str
        .toUpperCase()
        .replace(/ /g, '')
        .replace(/[^0-9A-F]/, 'F')
    if (str.length % 2 == 1) str += '0'
    str = str.match(/.{2}/g)
    var bytes = []
    for (let i = (size + (size % 2)) / 2 - 1; i >= 0; i--) {
        if (i < str.length) {
            bytes.unshift(`0x${str[i]}`)
        } else {
            bytes.unshift('0x00')
        }
    }
    return Buffer.from(bytes)
}

function read(addr, file) {
    if (!(addr in HEADER)) return
    var type = HEADER[addr][0]
    var data = file.subarray(addr, addr + HEADER[addr][1])

    switch (type) {
        case BitField:
            return littleEndianToInt(data).toString(2) // todo: interpret so there's a message like "P1, P2 (mempack), P4 (mempack+rumble)"
        case UInt:
        case Integer:
            return littleEndianToInt(data)
        case AsciiString:
            return bufferToString(data, 'ascii')
        case UTFString:
            return bufferToString(data)
        case Bytes:
            return bufferToStringLiteral(data)
    }
}

function write(addr, data, file) {
    if (!(addr in HEADER)) return
    var type = HEADER[addr][0]

    switch (type) {
        case BitField:
            if (isNaN(data)) {
                data = 1 // default to enable P1
            } else if (isNaN(`0b${data}`)) {
                data = Number(data)
            } else {
                data = Number(`0b${data}`) // parseInt(data, 2)
            }
            data = intToLittleEndian(data, HEADER[addr][1])
            break
        case UInt:
            if (isNaN(data) || Number(data) < 0) {
                data = 0
            } else {
                data = Number(data)
            }
            data = intToLittleEndian(data, HEADER[addr][1])
            break
        case Integer:
            data = isNaN(data) ? 0 : Number(data)
            data = intToLittleEndian(data, HEADER[addr][1])
            break
        case AsciiString:
            data = Buffer.from(data, 'ascii')
            break
        case UTFString:
            data = Buffer.from(data)
            break
        case Bytes:
            data = stringLiteralToBuffer(data, HEADER[addr][1])
    }

    return bufferInsert(file, addr, addr + HEADER[addr][1], data)
}

// returns true if m64 is updated
function only_1P_no_rumblepak(m64) {
    var ctrlr_flags = littleEndianToInt(m64.subarray(0x20, 0x20 + 4))

    // We can only have controller 1 connected and it mustn't have rumblepak
    // Other controllers' pak state can be ignored as long as they aren't connected
    const controller_1_present = (ctrlr_flags >> 0) & 1
    const controller_1_rumblepak = (ctrlr_flags >> 8) & 1
    const controller_2_present = (ctrlr_flags >> 1) & 1
    const controller_3_present = (ctrlr_flags >> 2) & 1
    const controller_4_present = (ctrlr_flags >> 3) & 1

    return (
        controller_1_present &&
        !controller_1_rumblepak &&
        !controller_2_present &&
        !controller_3_present &&
        !controller_4_present
    )
}

function fix_controllers(m64) {
    let newtas = m64.subarray(0, 0x400) // copy header
    newtas[0x20] = 1 // set controller flags
    newtas[0x21] = 0
    newtas[0x23] = 0
    let num_controllers = m64[0x15]
    newtas[0x15] = 1 // set number of controllers
    let sample_count = read(0x18, m64)
    newtas = write(0x18, sample_count / num_controllers, newtas)
    for (let i = 0x400; i < m64.length; i += 0x4 * num_controllers) {
        // copy controller 1 data
        newtas = Buffer.concat([newtas, m64.subarray(i, i + 4)])
    }
    return newtas
}

// =============
// File Handling (this should be moved to save.js)
// =============

// repeated code. allows for url/filename/size to be entered manually,
// it will use the attachment's properties if they arent passed
function downloadAndRun(attachment, callback, url, filename, filesize) {
    if (!url) url = attachment.url
    if (!filename) filename = attachment.filename
    if (!filesize) {
        if (attachment) {
            filesize = attachment.size
        } else {
            request(
                {
                    url: url,
                    method: 'HEAD',
                },
                (err, response) => {
                    // find the filesize
                    save.downloadFromUrl(
                        url,
                        `${save.getSavePath()}/${filename}`,
                        () => callback(filename)
                    )
                }
            )
            return
        }
    }

    save.downloadFromUrl(url, `${save.getSavePath()}/${filename}`, () =>
        callback(filename)
    )
}

// ===========
// Mupen Queue
// ===========

const DEFAULT_TIME_LIMIT = 5 * 60 * 30 // 5 minutes
var previous_time_limit = DEFAULT_TIME_LIMIT + 1
var MupenQueue = []

// removes the request at the front of the queue, whether or not it was run
function shiftQueue() {
    const request = MupenQueue.shift()
    if (request.cleanup) request.cleanup()
}

// removes a request from the front of the queue and starts the next one
// does nothing if it was already removed (ex. by forceskip)
function finishRequest(bot, request) {
    if (MupenQueue[0] !== request) return
    shiftQueue()
    NextProcess(bot)
}

// marks a request and everything else in its group to be skipped
function skipRequest(request) {
    request.skip = true
    if (request.group === null) return
    for (const r of MupenQueue) {
        if (r.group === request.group && r.process === null) r.skip = true
    }
}

function NextProcess(bot, retry = true) {
    //console.log(JSON.stringify(MupenQueue))
    if (MupenQueue.length == 0 || MupenQueue[0].process != null) {
        return // nothing to run, or something is currently running
    }
    var request = MupenQueue[0]
    while (request.skip) {
        shiftQueue()
        if (MupenQueue.length == 0) return
        request = MupenQueue[0]
    }

    const processing_start_time = process.hrtime.bigint()

    let preprocessTAS = () => {
        if (request.skip) {
            finishRequest(bot, request)
            return
        }

        // auto detect game
        let tasfile = request.local
            ? request.m64_url
            : save.getSavePath() + '/tas.m64'
        let m64 = fs.readFileSync(tasfile)
        let crc = CRCfromM64(m64)
        //console.log(KNOWN_CRC)
        //console.log(crc)
        if (crc in KNOWN_CRC == false) {
            // what if the user is the bot (internal calls?)
            if (crc == '') {
                // this is a strange case... maybe I'm opening the file too many times in this code?
                // for some reason, retrying immediately (0s delay) has worked every time this error has come up
                // Edit 2025: this error also comes up if the downloaded file is "no longer available"
                // a future fix is to access the message containing an m64 url and get an updated url to that attachment
                // this needs to be fixed in the command methods that call QueueAdd
                if (retry) {
                    setTimeout(() => {
                        // try again in 5s (just to be safe)
                        if (request.skip) finishRequest(bot, request)
                        else NextProcess(bot, false)
                    }, 5000)
                    return
                } else if (request.channel_id == null) {
                    console.log(
                        `ERROR: double empty CRC when running Mupen\n${JSON.stringify(request)}`
                    )
                } else {
                    bot.createMessage(
                        request.channel_id,
                        'Error: Failed to read CRC twice (could not read file?). Please ensure that links to files are not expired.'
                    )
                }
            } else if (request.channel_id == null) {
                console.log(
                    `ERROR: unknown CRC ${crc} when running Mupen\n${JSON.stringify(request)}`
                )
            } else {
                const formattedCRC = roms.formatCRC(Number(crc))
                const romName = roms.getRomNameFromM64Buffer(m64)
                bot.createMessage(
                    request.channel_id,
                    `<@${request.user_id}> The movie you provided belongs to the unsupported ROM \`${romName}\` (\`${formattedCRC}\`).\nFor a list of similar supported ROMs, try \`$ListCRC ${romName}\`.`
                )
            }
            shiftQueue() // this request cannot be run
            NextProcess(bot)
            return
        }

        if (!only_1P_no_rumblepak(m64)) {
            console.log(`Fixing controller flags for ${tasfile}`)
            m64 = fix_controllers(m64)
            fs.unlinkSync(tasfile)
            fs.writeFileSync(tasfile, m64)
        }

        // set timelimit if it's different
        if (request.time_limit != previous_time_limit) {
            // open timelimit.txt and put in the number // edit 2025: wait do I not do this here... ???
            // have timelimit.lua read that number
            previous_time_limit = request.time_limit
        }

        let runMupen = async () => {
            if (request.skip) {
                finishRequest(bot, request)
                return
            }
            await request.startup(m64, request)
            if (request.skip) {
                // skipped during startup, the callback still needs to clean up
                await request.callback(true, false, processing_start_time, m64, true)
                finishRequest(bot, request)
                return
            }
            const GAME = ` -g "${GAME_PATH}${KNOWN_CRC[crc]}.z64" `
            const CMD = `"${MUPEN_PATH}"${GAME}${request.cmdflags}`
            //console.log(CMD)
            let Mupen = cp.exec(CMD)
            request.process = Mupen
            Mupen.on('close', async (code, signal) => {
                if (request.skip) {
                    // report as TLE so that a skipped submission isn't DQed
                    await request.callback(true, false, processing_start_time, m64, true)
                } else if (fs.existsSync('TLE.txt')) {
                    // currently do nothing on time limit exceeded...
                    fs.unlinkSync('TLE.txt')
                    await request.callback(
                        true,
                        true,
                        processing_start_time,
                        m64
                    ) // pass true if the run timed out
                } else {
                    await request.callback(
                        false,
                        false,
                        processing_start_time,
                        m64
                    )
                }
                //if (code) console.log(`${code}: ${signal}`)

                finishRequest(bot, request)
            })
        }

        let start_type = m64.subarray(0x1c, 0x1c + 1)
        start_type = bufferToStringLiteral(start_type) // "01" = from savestate, "02" = from start
        if (!request.st_url) {
            // no savestate given, skip downloading savestate
            // force it to start from power on
            if (start_type == '01') {
                // "Your movie starts from savestate, but no st was provided"
                m64 = bufferInsert(m64, 0x1c, 0x1c + 1, Buffer.from([2]))
                fs.unlinkSync(tasfile)
                fs.writeFileSync(tasfile, m64)
            }
            runMupen()
            return
        } else if (start_type == '02' && request.st_url) {
            // make it start from a savestate and jump to this state
            m64 = bufferInsert(m64, 0x1c, 0x1c + 1, Buffer.from([1]))
            fs.unlinkSync(tasfile)
            fs.writeFileSync(tasfile, m64)
        } // else: from savestate and has savestate

        if (request.local) {
            runMupen()
            return
        }
        downloadAndRun(undefined, runMupen, request.st_url, 'tas.st')
    }

    if (request.local) {
        preprocessTAS()
        return
    }
    downloadAndRun(undefined, preprocessTAS, request.m64_url, 'tas.m64')
}

// converts an array of arguments for Mupen into a string
function buildCmdFlags(cmdline_args) {
    let cmd = ''
    for (let i = 0; i < cmdline_args.length; ++i) {
        // Lua scripts are included in an array formatted as follows:
        // [ "lua", "script1.lua", "script2.lua" ]
        if (Array.isArray(cmdline_args[i]) && cmdline_args[i][0] == 'lua') {
            const scripts = cmdline_args[i].slice(1)
            const str = scripts.join(';')
            cmd += ` -lua "${str}" `
            //console.log(`Added lua scripts: ${str}`);
            continue
        }

        if (cmdline_args[i].startsWith('-')) {
            cmd += cmdline_args[i]
        } else {
            cmd += ` "${cmdline_args[i]}" `
        }
    }
    return cmd
}

// adds a mupen request to the queue. Returns the 0-indexed position of the request
// the m64/st are saved as tas.m64/st
// if you want to run mupen with the -m64 argument that must be explicitly passed here
// startup is called after the download is complete but before mupen is run and is passed the m64 and the request
//    it can set request.skip to not run mupen, or change request.cmdflags
// callback is called once the mupen process closes, it is passed whether the time limit was exceeded or not (bool)
//    callback(TLE?: bool, CANT_RUN?: bool, START_TIME: bigint, M64: Buffer<ArrayBufferLike>, SKIPPED?: bool)
//    SKIPPED is true if the request was force skipped (TLE is also true)
// all processes are run with -lua ./timelimit.lua;
// channel_id is used to send a message if no game matches the tas being loaded
// user_id will be pinged if no game matches the tas being loaded (and a valid channel_id is provided)
// local_files = true means that m64_url is a filepath to an existing local tas file which will be run with -m64
// group = requests with the same (non-null) group are cancelled/skipped together
// cleanup is called when the request leaves the queue, even if it was skipped before running
// Ex. QueueAdd(bot, "...m64", "...st", ["-avi", "encode.avi", "-lua", "C:\\file.lua"], ()=>{}, ()=>{}, 0, 0, false)
function QueueAdd(
    bot,
    m64_url,
    st_url,
    cmdline_args,
    startup,
    callback,
    channel_id = null,
    user_id = null,
    time_limit = DEFAULT_TIME_LIMIT,
    local_files = false,
    group = null,
    cleanup = null
) {
    //console.log(`Adding ${m64_url}\n${st_url}\n${cmdline_args}\n${channel_id} ${user_id}\n${time_limit}`)
    if (local_files && cmdline_args.indexOf('-m64') < 0) {
        cmdline_args = ['-m64', m64_url, ...cmdline_args]
    }
    const cmd = buildCmdFlags(cmdline_args)

    //console.log(`cmd: "${cmd}"`)
    MupenQueue.push({
        m64_url: m64_url,
        st_url: st_url,
        cmdflags: cmd,
        startup: startup,
        callback: callback,
        channel_id: channel_id,
        user_id: user_id,
        time_limit: time_limit,
        skip: false,
        local: local_files,
        group: group,
        cleanup: cleanup,
        process: null,
    })
    //console.log(MupenQueue)
    if (MupenQueue.length == 1) {
        NextProcess(bot)
    }
    return MupenQueue.length
}

// ================
// Discord Commands
// ================

// return a list of urls to files that end with something in extensions
function parse_urls(extensions, msg, args) {
    if (!Array.isArray(extensions)) {
        // allow ".txt" or [".txt"]
        extensions = [extensions]
    }
    let urls = []
    for (const link of [...args, ...msg.attachments.map((v) => v.url)]) {
        let url = link.substring(0, link.lastIndexOf('?')) || link
        for (const ext of extensions) {
            if (url.endsWith(ext)) {
                urls.push(link)
            }
        }
    }
    return urls
}

// "discordapp.com/serverid/channelid/messageid/filename.extension?ex=code" => filename
function getDiscordFilename(discord_url) {
    let name = discord_url.split('/')
    name = name[name.length - 1] // "filename.extension?ex=code"
    name = name.substring(0, name.lastIndexOf('?')) || name // "filename.extension"
    return name.substring(0, name.lastIndexOf('.')) || name // "filename"
}

// "discordapp.com/serverid/channelid/messageid/filename.extension?ex=code" => filename.extension
function getUrlFilename(url) {
    return url.split('?')[0].split('/').pop()
}

// finds the savestate for a movie the same way Mupen does: everything between the first
// and last period is ignored (a.12.3.m64 => a.st). Returns '' if there's no match
function findSavestate(m64_url, st_urls) {
    const name = getUrlFilename(m64_url).toLowerCase().split('.')[0]
    return st_urls.find((url) =>
        [`${name}.st`, `${name}.savestate`].includes(getUrlFilename(url).toLowerCase())
    ) ?? ''
}

/**
 * Pairs movies with savestates. The first movie returned is the one to encode.
 * A lone savestate is shared by every movie, and the movie matching its name goes first.
 * @param {string[]} m64_urls
 * @param {string[]} st_urls
 * @returns {{movies: {m64_url: string, st_url: string}[], ignored: string[]}}
 */
function matchMovies(m64_urls, st_urls) {
    if (st_urls.length === 0) {
        // the first movie can play from power on, but ghosts need a savestate
        return {
            movies: [{ m64_url: m64_urls[0], st_url: '' }],
            ignored: m64_urls.slice(1),
        }
    }

    if (st_urls.length === 1) {
        const main = Math.max(m64_urls.findIndex((url) => findSavestate(url, st_urls)), 0)
        const ordered = [m64_urls[main], ...m64_urls.filter((_, i) => i !== main)]
        return {
            movies: ordered.map((m64_url) => ({ m64_url, st_url: st_urls[0] })),
            ignored: [],
        }
    }

    const movies = []
    const ignored = []
    for (const m64_url of m64_urls) {
        let st_url = findSavestate(m64_url, st_urls)
        if (!st_url && m64_urls.length === 1) st_url = st_urls[0]
        if (st_url) movies.push({ m64_url, st_url })
        else ignored.push(m64_url)
    }
    return { movies, ignored }
}

/*function parseOffset(arg) {
    var offset = parseInt(arg, 16);
    if (isNaN(offset)) {
        return {error: "Invalid Argument: offset must be a number"};
    } else if (!validOffset(offset)) {
        return {error: "Invalid Argument: offset is not a valid start location"};
    }
    return {offset: offset, error: false};
}*/

/**
 * Converts an RGB color to HSL.
 * @param {RGBcolor} color RGB values from 0-255.
 * @returns {[number, number, number]} [hue in degrees (0-360), saturation
 *  percentage (0-100), lightness percentage (0-100)]
 */
function toHSL(color) {
    let R = color.r / 255
    let G = color.g / 255
    let B = color.b / 255

    let M = Math.max(R, G, B)
    let m = Math.min(R, G, B)
    let C = M - m
    let H = 0
    if (C === 0) {
        H = 0
    } else if (M == R) {
        H = (G - B) / C + (G < B ? 6 : 0)
    } else if (M == G) {
        H = (B - R) / C + 2
    } else if (M == B) {
        H = (R - G) / C + 4
    }
    H = 60 * H

    let L = (M + m) / 2
    //V = M

    //SV = (V == 0) ? 0 : (C / V)
    let SL = C === 0 ? 0 : C / (1 - Math.abs(2 * L - 1))

    return [H, SL * 100, L * 100] // scale percentages
}

/**
 * Converts a list of ghosts and corresponding colours to a message formatted:
 * "emoji filename\n..." where the emoji is a standard colour that is closest
 * to the given colour.
 * @param {string[]} ghost_urls
 * @param {RGBcolor[]} ghost_colours
 * @returns {string} 
 */
function getGhostInfoText(ghost_urls, ghost_colours) {
    let HSLdist = (a, b) => { // weighted distance
        let hDiff = Math.abs(a[0] - b[0])
        hDiff = Math.min(hDiff, 360 - hDiff) // hue distance mod 360 degrees
        
        // hue is meaningless for near-grayscale colors, so damp its
        // contribution by how saturated the two colors actually are
        let hueConfidence = Math.sqrt((a[1] / 100) * (b[1] / 100))

        return Math.sqrt(
            0.7 * hueConfidence * hDiff ** 2 +
            0.2 * (a[1] - b[1]) ** 2 +
            0.1 * (a[2] - b[2]) ** 2
        )
    }

    const HSLs = [
        [352,72,52],
        [206,82,63],
        [34,91,50],
        [42,98,67],
        [99,36,52],
        [263,47,70],
        [14,48,53],
        [210,11,22],
        [210,4,91],
        [205,90,75],
        [348,77,81],
        [204,16,65],
    ]

    const HSL_EMOJI_MAP = {
        '352,72,52':'🔴', // red
        '206,82,63': '🔵', // blue
        '34,91,50': '🟠', // orange
        '42,98,67': '🟡', // yellow
        '99,36,52': '🟢', // green
        '263,47,70': '🟣', // purple
        '14,48,53': '🟤', // brown
        '210,11,22': '⚫', // black
        '210,4,91': '⚪', // white
        '205,90,75': '\u{1FA75}', // light blue heart
        '348,77,81': '\u{1FA77}', // pink heart
        '204,16,65': '\u{1FA76}' // grey heart
    }

    /*let toHexStr = (color) => (
        '#' +
        c.r.toString(16).padStart(2, '0') +
        c.g.toString(16).padStart(2, '0') +
        c.b.toString(16).padStart(2, '0')
    ).toUpperCase()*/

    let closest = function(c) {
        let best = HSLs[0]
        let bestDist = HSLdist(HSLs[0], c)
        for (let i = 1; i < HSLs.length; i++) {
            let d = HSLdist(HSLs[i], c)
            if (d < bestDist) {
                bestDist = d
                best = HSLs[i]
            }
        }
        return best
    }

    let result = ''
    let ghost_HSLs = ghost_colours.map(toHSL)

    for (let i = 0; i < ghost_urls.length; i++) {
        const c = closest(ghost_HSLs[i])
        result += HSL_EMOJI_MAP[c] + ' '
        result += ghost_urls[i]//getDiscordFilename(ghost_urls[i]).replaceAll('_', '\\_')
        result += '\n'
    }

    return result
}

function CRCfromM64(m64) {
    // empty/truncated download returns '' so callers can retry instead of crashing
    if (m64.length < 0xe4 + 4) return ''
    return m64.readUInt32BE(0xe4)
}

function GameName(m64) {
    const crc = CRCfromM64(m64)
    if (crc in KNOWN_CRC) {
        return KNOWN_CRC[crc].replaceAll('_', ' ')
    }
    return '?'
}

const MAX_GHOSTS = 4

// combines ignored files into one warning. Returns an empty array if there's nothing to warn about
function ignoredWarning(urls, reason) {
    if (urls.length === 0) return []
    const names = urls.map((url) => `\`${getUrlFilename(url)}\``).join(', ')
    return [`${names} ${urls.length === 1 ? 'was' : 'were'} ignored because ${reason}.`]
}

// returns an empty buffer if it fails
async function downloadBuffer(url) {
    try {
        const res = await fetch(url)
        return res.ok ? Buffer.from(await res.arrayBuffer()) : Buffer.alloc(0)
    } catch (err) {
        console.log(`Failed to download ${url}: ${err}`)
        return Buffer.alloc(0)
    }
}

// approximate speeds that Mupen runs at, in input frames per second
const ENCODE_FPS = 45
const RECORD_GHOST_FPS = 300

// estimates how many seconds Mupen will take to run an m64
function estimateRunTime(m64, fps) {
    // if version number at 0x004 is 1 or 2, then the input data starts at byte 0x200 instead of 0x400
    // Just assume it starts at 0x200 for a worse estimate
    // each input frame is made up of 4 bytes
    const frame_count = Math.max(Math.round((m64.length - 0x200) / 4), 0)
    const startup_time = 5 // for Mupen to open and close
    return frame_count / fps + startup_time
}

/**
 * Queues a movie to have its ghost recorded.
 * Sets ghost.ready if it succeeds, or ghost.unsupported if ghosts don't work on its ROM.
 * @param {Eris.Client} bot
 * @param {{url: string, st_url: string, path: string, ready: boolean}} ghost
 * @param {string} user_id
 * @param {string} group
 * @param {(m64: Buffer) => Promise<void>} on_start called before Mupen is run
 */
function RecordGhost(bot, ghost, user_id, group, on_start) {
    const LUAPATH = process.cwd() + '\\TimingLua\\'
    QueueAdd(
        bot,
        ghost.url,
        ghost.st_url,
        [
            '-m64',
            `${process.cwd() + save.getSavePath().substring(1)}/tas.m64`,
            '--close-on-movie-end',
            ['lua', ...LUA_TIMEOUT_PATH, LUAPATH + 'RecordGhost.lua'],
        ],
        async (m64, request) => {
            if (!GHOST_CRCS.includes(CRCfromM64(m64).toString())) {
                ghost.unsupported = true
                request.skip = true
                return
            }
            for (const file of [LUAPATH + 'tmp.ghost', LUAPATH + 'error.txt', ghost.path]) {
                if (fs.existsSync(file)) fs.unlinkSync(file)
            }
            await on_start(m64)
        },
        (tle, cant_run) => {
            if (tle || cant_run || !fs.existsSync(LUAPATH + 'tmp.ghost')) return
            fs.renameSync(LUAPATH + 'tmp.ghost', ghost.path)
            ghost.ready = true
        },
        null, // no channel, the encode's warnings cover any errors
        user_id,
        2 * 60 * 30 + 30 * 30, // 2.5 min
        false,
        group
    )
}

/**
 * Request a TAS to be encoded. Sends a message that's edited with progress.
 * @param {Eris.Client} bot 
 * @param {string} m64_url 
 * @param {Eris.TextableChannel} channel 
 * @param {Eris.User} author 
 * @param {string} st_url if no st is provided it will play the m64 from power on
 * @param {string[]} ghost_urls 
 * @param {RGBcolor[]} ghost_colours 
 * @param {boolean} transparent_ghosts 
 * @param {number | ""} ghost_sync_animation the animation index that ghosts will sync up on
 * @param {boolean} use_lua 
 * @param {*} ffmpeg_args post processing re-encode arguments
 * @param {{m64_url: string, st_url: string}[]} ghost_movies movies to record and play back as ghosts
 * @param {string[]} warnings shown in the final message's warning section
 * @returns {number} the position in the Mupen queue
 */
function EncodeTAS(
    bot,
    m64_url,
    channel,
    author,
    st_url = '',
    ghost_urls = [],
    ghost_colours = [],
    transparent_ghosts = false,
    ghost_sync_animation = '',
    use_lua = true,
    ffmpeg_args = {
        vcodec: 'libx264',
        acodec: 'aac',
        vrate: '',
        crf: '',
        arate: '128',
        clamp: false,
    },
    ghost_movies = [],
    warnings = []
) {
    const max_movies = Math.max(MAX_GHOSTS - ghost_urls.length, 0)
    const over_limit = [
        ...ghost_urls.slice(MAX_GHOSTS),
        ...ghost_movies.slice(max_movies).map((movie) => movie.m64_url),
    ]
    ghost_urls = ghost_urls.slice(0, MAX_GHOSTS)

    let ghosts = [
        ...ghost_urls.map((url, i) => ({
            url: url,
            path: `${save.getFullSavePath()}/${i}.ghost`,
            ready: true,
        })),
        ...ghost_movies.slice(0, max_movies).map((movie, i) => ({
            url: movie.m64_url,
            st_url: movie.st_url,
            path: `${save.getFullSavePath()}/recorded${i}.ghost`,
            ready: false, // set once it's recorded
        })),
    ]

    const DEFAULTS = [ // CVD inspired
        '#005AC8',
        '#FA7850',
        '#0AB45A',
        '#8214A0',
        '#F0F032',
        '#333333',
        '#FFFFFF',
        '#14D2DC',
        '#FF0000',
    ]
    
    const N = ghost_colours.length
    for (let i = 0; i < ghosts.length - N; i++) {
        ghost_colours.push(rgbcolor(DEFAULTS[i % DEFAULTS.length]))                      
    }
    ghosts.forEach((ghost, i) => { ghost.colour = ghost_colours[i] })
    const ghost_paths = ghosts.map((ghost) => ghost.path)
    
    const filename = getDiscordFilename(m64_url)
    const out_filename = MUPEN_USES_FFMPEG ? 'encode.mp4' : 'encode.avi'
    const CWD = process.cwd()

    const escaped_filename = getDiscordFilename(m64_url).replaceAll('_', '\\_')
    const has_st = st_url.length > 0
    const FILE_FIELD = {
        name: 'File' + (has_st ? 's' : ''),
        //value: escaped_filename + ` ([m64](${m64_url}))` + (has_st ? ` ([savestate](${st_url}))` : ''),
        value: m64_url + (has_st ? `\n${st_url}` : ''),
        inline: true
    }

    const getMupenArgs = () => {
        const mupen_args = [
            '-m64',
            `${CWD + save.getSavePath().substring(1)}/tas.m64`,
            '-avi',
            out_filename,
        ]

        // lua args for the input visualizer, ghost playback, and the timelimit
        // nolua only has a timelimit when there are ghosts
        const scripts = use_lua ? [...LUA_SCRIPTS] : ghosts.length ? [...LUA_TIMEOUT_PATH] : []
        if (ghosts.length) scripts.push(CWD + '\\TimingLua\\PlayGhosts.lua')
        if (use_lua || scripts.length) mupen_args.push(['lua', ...scripts])
        return mupen_args
    }

    // variables that must be captured in both startup and cleanup code
    let progress_msg = null
    let finished = false
    const recordings = ghosts.filter((ghost) => !ghost.ready)

    // the progress message covers every recording and then the encode, each taking up a
    // portion of the bar based on its estimated time
    let run_times = null
    let current_run = -1
    let last_percent = 0
    const fields = [FILE_FIELD]

    const startProgress = async (run, title, m64) => {
        if (run_times === null) {
            const urls = [...recordings.map((ghost) => ghost.url), m64_url]
            const m64s = await Promise.all(
                urls.map((url, i) => (i === run ? m64 : downloadBuffer(url)))
            )
            run_times = m64s.map((buffer, i) => {
                if (i === recordings.length) return estimateRunTime(buffer, ENCODE_FPS)
                const supported = GHOST_CRCS.includes(CRCfromM64(buffer).toString())
                return supported ? estimateRunTime(buffer, RECORD_GHOST_FPS) : 0
            })
            fields.push({
                name: "Game",
                value: GameName(m64s[m64s.length - 1]),
                inline: true
            })
        }
        current_run = run

        const sum = (times) => times.reduce((a, b) => a + b, 0)
        const total = sum(run_times)
        const start_percent = (100 * sum(run_times.slice(0, run))) / total
        const end_percent = Math.min((100 * sum(run_times.slice(0, run + 1))) / total, 99.99)
        last_percent = Math.max(last_percent, start_percent)

        const getEmbed = () => {
            const n = Math.min(Math.floor(last_percent / 10), 10)
            const progress = '```[' + '='.repeat(n) + ' '.repeat(10 - n) + ']```'
            return {
                embed: {
                    title: `${title}... ${progress} ${last_percent.toFixed(2)}%`,
                    footer: {
                        text: `Requested by ${author.username}`,
                        icon_url: author.avatarURL
                    },
                    fields: fields,
                    color: 0xFF0000,
                }
            }
        }

        if (progress_msg) {
            await progress_msg.edit(getEmbed()).catch(() => {})
        } else {
            progress_msg = await bot.createMessage(channel.id, getEmbed()).catch(() => null)
            if (finished) { // skipped while the message was being sent
                progress_msg?.delete().catch(() => {})
                progress_msg = null
            }
        }

        const updateProgress = async () => {
            const ms_between_edits = 3000
            const start_time = Date.now()
            while (last_percent < end_percent) {
                await new Promise((r) => setTimeout(r, ms_between_edits))
                if (progress_msg == null || current_run !== run) return
                const elapsed = (Date.now() - start_time) / 1000 / run_times[run]
                const jitter = Math.random() * 10 - 5 // random value in [-5.00, 5.00]
                const percent = start_percent + (end_percent - start_percent) * elapsed + jitter
                last_percent = Math.min(Math.max(percent, last_percent + 0.01), end_percent)
                await progress_msg.edit(getEmbed()).catch(() => {})
            }
        }

        updateProgress() // call asynchronously
    }

    const cleanup = () => {
        finished = true
        progress_msg?.delete().catch(() => {})
        progress_msg = null
        for (const ghost_path of ghost_paths) {
            if (fs.existsSync(ghost_path)) fs.unlinkSync(ghost_path)
        }
    }

    // record the ghosts right before the encode
    const group = recordings.length ? `${author.id}-${Date.now()}` : null
    recordings.forEach((ghost, i) => {
        RecordGhost(bot, ghost, author.id, group, (m64) =>
            startProgress(i, `Recording ghost ${i + 1}`, m64)
        )
    })

    return QueueAdd(
        bot,
        m64_url,
        st_url,
        getMupenArgs(),
        async (m64, request) => {
            // startup
            var err = null
            if (fs.existsSync('./encode.avi')) {
                fs.unlinkSync('./encode.avi')
            }
            if (fs.existsSync('./encode.mp4')) {
                fs.unlinkSync('./encode.mp4')
            }
            if (ghosts.length) {
                const supported = GHOST_CRCS.includes(CRCfromM64(m64).toString())
                const getUrls = (list) => list.map((ghost) => ghost.url)
                const unsupported = supported
                    ? getUrls(ghosts.filter((ghost) => ghost.unsupported))
                    : [...getUrls(ghosts), ...over_limit]
                const failed = ghosts.filter((ghost) => !ghost.ready && !ghost.unsupported)
                warnings.push(
                    ...ignoredWarning(unsupported, 'ghosts are only supported on the USA and JP ROMs'),
                    ...ignoredWarning(supported ? over_limit : [], `there can be at most ${MAX_GHOSTS} ghosts`),
                    ...ignoredWarning(supported ? getUrls(failed) : [], 'no ghost data could be generated')
                )
                ghosts = supported ? ghosts.filter((ghost) => ghost.ready) : []
                if (ghosts.length === 0) request.cmdflags = buildCmdFlags(getMupenArgs())
            }
            if (ghosts.length) {
                if (fs.existsSync('./TimingLua/ghostlist.txt')) {
                    fs.unlinkSync('./TimingLua/ghostlist.txt')
                }
                const uploaded = ghosts.filter((ghost) => !ghost.st_url)
                for (const ghost of uploaded) {
                    if (fs.existsSync(ghost.path)) {
                        fs.unlinkSync(ghost.path)
                    }
                }
                fs.writeFileSync(
                    './TimingLua/ghostlist.txt',
                    [
                        // data read by PlayGhosts.lua
                        transparent_ghosts.toString(),
                        ghost_sync_animation,
                        ghosts
                            .map(({ colour: c }) =>
                                c.ok ? c.r + ' ' + c.g + ' ' + c.b : ''
                            )
                            .join(' '),
                        ...ghosts.map((ghost) => ghost.path),
                    ].join('\n')
                )
                await save.downloadAllFromUrl(
                    uploaded.map((ghost) => ghost.url),
                    uploaded.map((ghost) => ghost.path)
                )
            }

            await startProgress(recordings.length, 'Encoding', m64)
        },
        async (tle, cant_run, start_time, m64, skipped) => {
            // callback
            let start_msg = progress_msg
            if (skipped) {
                progress_msg = null
                start_msg?.delete().catch(() => {})
                return
            }
            if (cant_run) {
                bot.createMessage(
                    channel.id,
                    `Error: m64 cannot be played back. Ensure your TAS has 1 controller and does not use rumblepak <@${author.id}>`
                )
                progress_msg = null
                start_msg.delete().catch(() => {})
                return
            }

            if (!fs.existsSync(`./${out_filename}`)) {
                if (
                    fs.existsSync(
                        path.dirname(MUPEN_PATH) + `/${out_filename}`
                    )
                ) {
                    fs.renameSync(
                        path.dirname(MUPEN_PATH) + `/${out_filename}`,
                        `./${out_filename}`
                    )
                } else {
                    bot.createMessage(
                        channel.id,
                        `Error: ${out_filename} not found (Mupen crashed) <@${author.id}>`
                    )
                    console.trace()
                    progress_msg = null
                    start_msg.delete().catch(() => {})
                    return
                }
            }

            let stats = fs.statSync(`./${out_filename}`)

            if (stats.size === 0) {
                fs.unlinkSync(`./${out_filename}`)
                bot.createMessage(
                    channel.id,
                    `Error: ${out_filename} is 0 bytes. There was likely a crash when attempting to encode <@${author.id}>. If this is a repeated error, request a bot owner to reset the codec by manually starting a capture.`
                )
                progress_msg = null
                start_msg.delete().catch(() => {})
                return
            }

            let length =
                1000 *
                Number(
                    cp.execSync(
                        `ffprobe ${out_filename} -v quiet -show_entries format=duration -of default=noprint_wrappers=1:nokey=1`
                    )
                )

            let fields = [
                FILE_FIELD,
                { 
                    name: "Game",
                    value: GameName(m64),
                    inline: true
                }
            ]
            start_msg = await progress_msg.edit({
                embed: {
                    title: `Encoded. Uploading...`,
                    footer: {
                        text: `Requested by ${author.username}`,
                        icon_url: author.avatarURL
                    },
                    fields: fields,
                    color: 0xFF0000,
                }
            }).catch(
                () => {}
            )
            progress_msg = null // don't let the startup code keep editing this

            try {
                const filesize_limit =
                    channel.guild !== undefined
                        ? [20e6, 20e6, 50e6, 100e6][
                                channel.guild.premiumTier
                            ]
                        : 20e6 // in bytes
                let cmd = `ffmpeg -y -i ${out_filename} -c:v ${ffmpeg_args.vcodec} -c:a ${ffmpeg_args.acodec} -vf fps=30 `

                if (!ffmpeg_args.clamp) {
                    cmd += ffmpeg_args.vrate
                        ? `-maxrate ${ffmpeg_args.vrate}k -bufsize ${ffmpeg_args.vrate}k `
                        : ''
                    cmd += ffmpeg_args.crf
                        ? `-crf ${ffmpeg_args.crf} `
                        : ''
                    cmd += ffmpeg_args.arate
                        ? `-b:a ${ffmpeg_args.arate}k `
                        : '-an '
                } else {
                    cmd += ffmpeg_args.crf
                        ? `-crf ${Math.max(ffmpeg_args.crf, 1)} `
                        : '' // crf 0 overrides vbv
                    const trate = (8 * filesize_limit) / length // 8 * because bits/bytes

                    if (trate < 128) {
                        bot.createMessage(
                            channel.id,
                            'Your m64 is too long to be size constrained.'
                        )
                        progress_msg = null
                        start_msg.delete().catch(() => {})
                        return
                    }

                    const arate = Math.min(
                        16 * Math.floor(trate / 128),
                        128
                    ) // Multiple of 16kb/s between 0 and 1024kb/s total rate
                    const vrate = (trate - arate) * 0.9 // Make up for header and vbv bitrate overshoot

                    //console.log(length);

                    cmd += `-maxrate ${vrate}k -bufsize ${vrate}k -b:a ${arate}k `
                }

                cmd += `-pix_fmt yuv420p -fs ${filesize_limit * 0.9} encode-compressed.mp4` // 0.9 as a hacky workaround for ffmpeg overshoot + header
                cp.execSync(cmd)
                //console.log(cmd);

                stats = fs.statSync('./encode-compressed.mp4')
                length -=
                    1000 *
                    Number(
                        cp.execSync(
                            'ffprobe encode-compressed.mp4 -v quiet -show_entries format=duration -of default=noprint_wrappers=1:nokey=1'
                        )
                    )

                const elapsed_seconds = Math.max(
                    Number.EPSILON,
                    Number(process.hrtime.bigint() - start_time) /
                        1_000_000_000
                )
                const encode_frame_count = Number(
                    cp.execSync(
                        'ffprobe encode-compressed.mp4 -v quiet -count_frames -select_streams v:0 -show_entries stream=nb_read_frames -of default=noprint_wrappers=1:nokey=1'
                    )
                )
                const effective_fps = encode_frame_count / elapsed_seconds
                const video = fs.readFileSync('./encode-compressed.mp4')

                if (ghosts.length) {
                    const urls = [m64_url, ...ghosts.map((ghost) => ghost.url)]
                    const colours = [rgbcolor('#FF0000'), ...ghosts.map((ghost) => ghost.colour)]
                    let ghost_info = getGhostInfoText(urls, colours)
                    if (ghost_info.length > 1024) { // discord's embed field limit
                        ghost_info = getGhostInfoText(
                            urls.map((url) => getUrlFilename(url).replaceAll('_', '\\_')),
                            colours
                        )
                    }
                    fields.push({
                        name: "Ghosts",
                        value: ghost_info,
                        inline: false
                    })
                }

                if (warnings.length) {
                    fields.push({
                        name: "⚠️ Warning",
                        value: warnings.join('\n').substring(0, 1024), // discord's embed field limit
                        inline: false
                    })
                }

                await bot.createMessage(
                    channel.id,
                    {
                        content: `<@${author.id}> Encode Complete:`,
                        embed: {
                            //title: "Encode Complete",
                            //description:
                            footer: {
                                text: `Encoded in ${elapsed_seconds.toFixed(2)}s at ${effective_fps.toFixed(0)} FPS`
                            },
                            color: 0xFF0000,
                            fields: fields,
                            timestamp: new Date().toISOString()
                        }
                    },
                    {
                        file: video,
                        name: `${filename}.mp4`
                    }
                )

                start_msg.delete().catch(() => {})

            } catch (err) {
                bot.createMessage(
                    channel.id,
                    `Something went wrong <@${author.id}> \`\`\`${err}\`\`\``
                )
                console.log(err)
            } finally {
                fs.unlinkSync('./encode-compressed.mp4')
            }
        },
        channel.id,
        author.id,
        2 * 60 * 30 + 30 * 30, // 2.5 min
        false,
        group,
        cleanup
    )
}


module.exports = {
    name: 'm64 Editor',
    short_name: 'm64',

    rerecords: {
        name: 'rerecords',
        aliases: ['rerecord', 'rr'],
        short_descrip: 'Change rerecord amount',
        full_descrip:
            'Usage: `$rr <num_rerecords> <m64 attachment>`\nChanges the rerecords count in the attached m64. If the number provided is less than 0, it will edit it to be 0. If it exceeds the maximum 4-byte integer (4294967295) then it will edit it to be the max.',
        hidden: true,
        function: function (bot, msg, args) {
            // make sure there's enough arguments
            if (args.length == 0) {
                return 'Missing Arguments: `$rr <num_rerecords> <m64 attachment>`'
            } else if (isNaN(args[0])) {
                return 'Invalid Argument: rerecords must be a number'
            }

            let m64_url = parse_urls('.m64', msg, args)
            if (m64_url.length == 0) {
                return 'Missing Arguments: No m64 specified `$rr <num_rerecords> <m64 attachment>`'
            }
            m64_url = m64_url[0]

            // force rerecords in range of [0, 4 byte max]
            const MAX_RR = parseInt(0xffffffff)
            const LOCATION = parseInt(0x10)
            const SIZE = 4

            var rerecords = parseInt(args[0])
            if (rerecords > MAX_RR) {
                rerecords = MAX_RR
                bot.createMessage(
                    msg.channel.id,
                    'WARNING: Max rerecord count exceeded'
                )
            } else if (rerecords < 0) {
                rerecords = 0
                bot.createMessage(
                    msg.channel.id,
                    'WARNING: Min rerecord count exceeded'
                )
            }

            function updateRerecords(filename) {
                fs.readFile(
                    `${save.getSavePath()}/${filename}`,
                    async (err, m64) => {
                        if (err) {
                            bot.createMessage(
                                msg.channel.id,
                                `Something went wrong\`\`\`${err}\`\`\``
                            )
                        } else {
                            let rr_hex = intToLittleEndian(rerecords, SIZE)
                            let old_rr = littleEndianToInt(
                                m64.subarray(LOCATION, LOCATION + SIZE)
                            )
                            let new_m64 = bufferInsert(
                                m64,
                                LOCATION,
                                LOCATION + SIZE,
                                rr_hex
                            )

                            try {
                                await bot.createMessage(
                                    msg.channel.id,
                                    `Rerecords changed from ${old_rr} to ${rerecords}`,
                                    {
                                        file: new_m64,
                                        name: filename,
                                    }
                                )
                                fs.unlinkSync(
                                    `${save.getSavePath()}/${filename}`
                                )
                            } catch (err) {
                                bot.createMessage(
                                    msg.channel.id,
                                    `Something went wrong\`\`\`${err}\`\`\``
                                )
                            }
                        }
                    }
                )
            }

            downloadAndRun(m64_url, updateRerecords)
        },
    },

    description: {
        name: 'description',
        aliases: ['descrip'],
        short_descrip: 'Edit description',
        full_descrip:
            'Usage: `$descrip [new description] <m64 attachment>`\nChanges the description in the attached m64. Spaces are allowed in the new description.',
        hidden: true,
        function: function (bot, msg, args) {
            let m64_url = parse_urls('.m64', msg, args)
            if (m64_url.length == 0) {
                return 'Missing Arguments: No m64 specified `$descrip [new description] <m64 attachment>`'
            }
            m64_url = m64_url[0]

            const LOCATION = parseInt(0x300)
            const SIZE = 256

            var descrip = Buffer.from(args.join(' '), 'utf8')
            if (Buffer.byteLength(descrip) > SIZE) {
                descrip = descrip.subarray(0, SIZE)
                bot.createMessage(
                    msg.channel.id,
                    'WARNING: Max length exceeded'
                )
            }
            while (Buffer.byteLength(descrip) < SIZE) {
                // force to fill
                descrip = Buffer.concat([descrip, Buffer.from([0])])
            }

            function updateDescrip(filename) {
                fs.readFile(
                    `${save.getSavePath()}/${filename}`,
                    async (err, m64) => {
                        if (err) {
                            bot.createMessage(
                                msg.channel.id,
                                `Something went wrong\`\`\`${err}\`\`\``
                            )
                        } else {
                            let old_descrip = m64.subarray(
                                LOCATION,
                                LOCATION + SIZE
                            )
                            let new_m64 = bufferInsert(
                                m64,
                                LOCATION,
                                LOCATION + SIZE,
                                descrip
                            )

                            try {
                                await bot.createMessage(
                                    msg.channel.id,
                                    `Description changed from \`${bufferToString(old_descrip)}\` to \`${bufferToString(descrip)}\``,
                                    {
                                        file: new_m64,
                                        name: filename,
                                    }
                                )
                                fs.unlinkSync(
                                    `${save.getSavePath()}/${filename}`
                                )
                            } catch (err) {
                                bot.createMessage(
                                    msg.channel.id,
                                    `Something went wrong\`\`\`${err}\`\`\``
                                )
                            }
                        }
                    }
                )
            }

            downloadAndRun(m64_url, updateDescrip)
        },
    },

    author: {
        name: 'author',
        aliases: ['authors', 'auth'],
        short_descrip: "Edit author's name",
        full_descrip:
            'Usage: `$auth [new name] <m64 attachment>`\nChanges the author in the attached m64 file. You can uses spaces in the new name.',
        hidden: true,
        function: function (bot, msg, args) {
            let m64_url = parse_urls('.m64', msg, args)
            if (m64_url.length == 0) {
                return 'Missing Arguments: No m64 specified `$auth [new name] <m64 attachment>`'
            }
            m64_url = m64_url[0]

            const LOCATION = parseInt(0x222)
            const SIZE = 222
            var author = Buffer.from(args.join(' '), 'utf8')
            if (Buffer.byteLength(author) > SIZE) {
                author = author.subarray(0, SIZE)
                bot.createMessage(
                    msg.channel.id,
                    'WARNING: Max length exceeded'
                )
            }
            while (Buffer.byteLength(author) < SIZE) {
                // force to fill
                author = Buffer.concat([author, Buffer.from([0])])
            }

            function updateAuthor(filename) {
                fs.readFile(
                    `${save.getSavePath()}/${filename}`,
                    async (err, m64) => {
                        if (err) {
                            bot.createMessage(
                                msg.channel.id,
                                `Something went wrong\`\`\`${err}\`\`\``
                            )
                        } else {
                            let old_author = m64.subarray(
                                LOCATION,
                                LOCATION + SIZE
                            )
                            let new_m64 = bufferInsert(
                                m64,
                                LOCATION,
                                LOCATION + SIZE,
                                author
                            )

                            try {
                                await bot.createMessage(
                                    msg.channel.id,
                                    `Author changed from \`${bufferToString(old_author)}\` to \`${bufferToString(author)}\``,
                                    {
                                        file: new_m64,
                                        name: filename,
                                    }
                                )
                                fs.unlinkSync(
                                    `${save.getSavePath()}/${filename}`
                                )
                            } catch (err) {
                                bot.createMessage(
                                    msg.channel.id,
                                    `Something went wrong\`\`\`${err}\`\`\``
                                )
                            }
                        }
                    }
                )
            }

            downloadAndRun(m64_url, updateAuthor)
        },
    },

    header: {
        name: 'm64header',
        short_descrip: 'List header table',
        full_descrip: 'Usage: `$header`\nLists the m64 header table',
        hidden: true,
        function: function (bot, msg, args) {
            var result = ''
            Object.keys(HEADER).forEach((offset) => {
                result += `0x${parseInt(offset).toString(16).toUpperCase().padStart(2, '0')} ${HEADER[offset][2]}\n`
            })
            return `\`\`\`${result}\`\`\``
        },
    },

    /*m64read:{ // shortcuts for editing m64s
        name: `m64read`,
        aliases: [],
        short_descrip: `read header data`,
        full_descrip: "Usage: `$m64read <offset> <m64>`\nReads header data given an offset and an m64. To see the list of relevant offsets use `$m64header`. An m64 attachment or url (after the address) will be accepted.",
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Argument: `$m64read <address> <m64>`"
        var offset = parseOffset(args.shift())
        if (offset.error) return offset.error
        offset = offset.offset
        }
    },

    m64write:{
        name: `m64write`,
        aliases: [],
        short_descrip: ``,
        full_descrip: "Usage: `$m64write <offset> [data] <m64 attachment>`\n.If `[data]` is nothing, an appropriate default value is used. Note: this requires an attachment to be uploaded with the command (sending a url to an m64 won't work).",
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Arguments: "
        var offset = parseOffset(args.shift())
        if (offset.error) return offset.error
        offset = offset.offset


        }
    },

    set_jp:{
        name: ``,
        aliases: [],
        short_descrip: ``,
        full_descrip: ``,
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Argument: "
        }
    },

    set_us:{
        name: ``,
        aliases: [],
        short_descrip: ``,
        full_descrip: ``,
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Argument: "
        }
    },

    startsave:{
        name: ``,
        aliases: [],
        short_descrip: ``,
        full_descrip: ``,
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Argument: "
        }
    },

    startpoweron:{
        name: ``,
        aliases: [],
        short_descrip: ``,
        full_descrip: ``,
        hidden: true,
        function: async function(bot, msg, args) {
        if (args.length < 1) return "Missing Argument: "
        }
    },*/

    info: {
        name: 'm64info',
        aliases: [],
        short_descrip: 'Reads important header data',
        full_descrip:
            'Usage: `$m64info <m64 attachment>`\nReads the authors, description, rerecords, and ROM CRC.',
        hidden: true,
        function: function (bot, msg, args) {
            let m64_url = parse_urls('.m64', msg, args)
            if (m64_url.length == 0 ) {
                return 'Missing Arguments: No m64 specified `$m64info <m64 attachment>`'
            }
            m64_url = m64_url[0]

            function info(filename) {
                fs.readFile(
                    `${save.getSavePath()}/${filename}`,
                    async (err, m64) => {
                        if (err) {
                            bot.createMessage(
                                msg.channel.id,
                                `Something went wrong\`\`\`${err}\`\`\``
                            )
                        } else {
                            let author = bufferToString(
                                m64.subarray(0x222, 0x222 + 222)
                            )
                            let descrip = bufferToString(
                                m64.subarray(0x300, 0x300 + 256)
                            )
                            let rr = littleEndianToInt(
                                m64.subarray(0x10, 0x10 + 4)
                            )
                            let crc = Buffer.copyBytesFrom(m64.subarray(0xe4, 0xe4 + 4))
                            crc = bufferToStringLiteral(crc.reverse()) // reverse
                            let rom = GameName(m64)

                            try {
                                await bot.createMessage(msg.channel.id, {
                                    embed: {
                                        fields: [
                                            {
                                                name: "Author(s)",
                                                value: author,
                                                inline: true
                                            },
                                            {
                                                name: "Rerecords",
                                                value: rr,
                                                inline: true
                                            },
                                            {
                                                name: "ROM",
                                                value: `${rom} \`(${crc})\``,
                                                inline: false
                                            },
                                            {
                                                name: "Description",
                                                value: descrip,
                                                inline: false
                                            },
                                        ],
                                        color: 0xFF0000,
                                    }
                                })
                                fs.unlinkSync(
                                    `${save.getSavePath()}/${filename}`
                                )
                            } catch (err) {
                                bot.createMessage(
                                    msg.channel.id,
                                    `Something went wrong\`\`\`${err}\`\`\``
                                )
                            }
                        }
                    }
                )
            }

            downloadAndRun(msg.attachments[0], info)
        },
    },

    encode: {
        name: 'encode',
        aliases: [],
        short_descrip: 'Encode an m64',
        full_descrip:
            'Usage: `$encode [cancel/forceskip/queue/nolua/maxvbitrate=<bitrate>/crf=<crf>/abitrate=<bitrate>/constrainsize/transparent/colors=<colors>] <m64> [st/savestate] [ghosts]`\nDownloads the files, makes an encode, and uploads the recording.\n\nIf your encode is queued and you want to cancel it, use `$encode cancel`.\n\nIf the bot is not processing the queue, contact an admin to use `$encode forceskip` to skip the encode at the front of the queue (you cannot cancel your own encode if it is currently processing, you will need to use forceskip instead).\n\nPassing\n`nolua/no-lua/disable-lua` will not run the input visualzing/ram watch lua script,\n`maxvbitrate/max-v-bitrate/maxvrate/max-v-bitrate/mb:v/m-b:v` will set the maximum video bitrate,\n`crf` will set the target constant rate factor (lower is better, defaults to not passing the parameter in ffmpeg),\n`abitrate/a-bitrate/arate/a-rate/b:a` sets the audio bitrate, and\n`constrainsize/clamp` will automatically adjust maximum bitrate such that the video will not exceed the filesize limit, overriding your bitrate settings but still targeting CRF.\n\nUse \`$getghost\` to create a .ghost file, and upload it with this command to encode both TAS files at once. You can also upload multiple m64s: the movie that matches the savestate\'s name (or the first m64) is encoded and the others are played back as ghosts (up to 4). If there is one savestate it is used for every m64. Include \`transparent\` or \`invis\` to make the ghosts semi-transparent. Use \`c=list,of,colours\` to define the colours for the ghosts. Colours can be RGB codes or standard colour names. By default it will sync to the first time the animation changes, to choose a specific animation to sync on, use \`sync=#\` or \`sync=none\`.',
        hidden: true,
        function: async (bot, msg, args) => {
            //return `This command is currently disabled`
            //if (!users.hasCmdAccess(msg)) return `This command is currently disabled`//`You do not have permission to use this command`

            // alternate uses
            // toDo: mupen process command (users with access can cancel anything in the queue after providing an index)
            if (args.length === 1) {
                switch (args[0].toUpperCase()) {
                    case 'CANCEL':
                        for (let i = 0; i < MupenQueue.length; i++) {
                            if (
                                MupenQueue[i].user_id == msg.author.id &&
                                MupenQueue[i].process === null &&
                                !MupenQueue[i].skip
                            ) {
                                skipRequest(MupenQueue[i]) // mark to be skipped instead of removing it to try and avoid async problems
                                const url = MupenQueue[i].m64_url.split('/')
                                return `${url[url.length - 1]} will be skipped` // gives filename
                            }
                        }

                        return 'You do not have an encode request in queue.'
                    case 'FORCESKIP':
                        if (MupenQueue.length == 0) {
                            return 'Queue is empty'
                        }
                        if (
                            users.hasCmdAccess(msg) ||
                            msg.author.id === MupenQueue[0].user
                        ) {
                            const encode = MupenQueue[0]
                            const mupen = encode.process
                            skipRequest(encode)
                            if (mupen && mupen.exitCode === null) {
                                // kill the whole tree since exec runs Mupen inside of a shell
                                // the queue advances once the process closes
                                cp.exec(`taskkill /pid ${mupen.pid} /T /F`, (err) => {
                                    if (err) console.log(`Failed to kill Mupen: ${err}`)
                                })
                            } else {
                                finishRequest(bot, encode)
                            }
                            return `Encode skipped: \`\`\`${JSON.stringify({ ...encode, process: undefined })}\`\`\``
                        }
                        break
                    case 'QUEUE': {
                        if (MupenQueue.length == 0) {
                            return 'Queue is empty'
                        }
                        let result = ''
                        let dm

                        for (let i = 0; i < MupenQueue.length; ++i) {
                            result += `${i + 1}. `

                            if (MupenQueue[i].user_id === null) {
                                result += '[no user] '
                            } else {
                                dm = await bot.getDMChannel(
                                    MupenQueue[i].user_id
                                ) // no catch...
                                result += `${dm.recipient.username} `
                            }

                            if (MupenQueue[i].channel_id === null) {
                                result += '(no channel)'
                            } else if (MupenQueue[i].channel_id === dm?.id) {
                                result += '(DM)'
                            } else {
                                result += `(<#${MupenQueue[i].channel_id}>)`
                            }

                            result += '\n'
                        }

                        return result
                    }
                }
            }

            // look for m64 & st as either a URL in the arguments, or an attachment
            let m64_url = parse_urls('.m64', msg, args)
            let st_url = parse_urls(['.st', '.savestate'], msg, args)
            let ghost_urls = parse_urls('.ghost', msg, args)

            if (m64_url.length == 0 /* || !st_url*/)
                return 'Missing/Invalid Arguments: `$encode [cancel/forceskip/queue/nolua/maxvbitrate=<bitrate>/crf=<crf>/abitrate=<bitrate>/constrainsize] <m64> [st/savestate]`'

            // the first match is encoded, any others are played back as ghosts
            const { movies, ignored } = matchMovies(m64_url, st_url)
            const warnings = ignoredWarning(ignored, 'no matching savestate was found')
            if (movies.length === 0) return `⚠️ ${warnings[0]}`
            m64_url = movies[0].m64_url
            st_url = movies[0].st_url
            const ghost_movies = movies.slice(1)

            let ghosts_transparent = false
            let ghost_sync_animation = ''
            let ghost_colours = []

            const ffmpeg_args = {
                vcodec: 'libx264',
                acodec: 'aac',
                vrate: '',
                crf: '',
                arate: '128',
                clamp: false,
            }
            let use_lua = true

            for (const arg of args) {
                if (
                    ['NOLUA', 'NO-LUA', 'DISABLE-LUA', 'LUABEGONE!'].includes(
                        arg.toUpperCase()
                    )
                ) {
                    use_lua = false
                } else if (
                    ['H265', 'H.265', 'HEVC'].includes(arg.toUpperCase())
                ) {
                    ffmpeg_args.vcodec = 'libx265'
                } else if (
                    ['CLAMP', 'CONSTRAINSIZE'].includes(arg.toUpperCase())
                ) {
                    ffmpeg_args.clamp = true
                } else if (
                    ['TRANSPARENT', 'INVIS'].includes(arg.toUpperCase())
                ) {
                    ghosts_transparent = true
                } else if (!ffmpeg_args.clamp && arg.includes('=')) {
                    const values = arg.split('=')

                    switch (values[0].toUpperCase()) {
                        case 'MAXVRATE':
                        case 'MAX-V-RATE':
                        case 'MAXVBITRATE':
                        case 'MAX-V-BITRATE':
                        case 'MB:V':
                        case 'M-B:V':
                            values[1] = parseInt(values[1])
                            if (values[1] !== values[1] || values[1] < 64)
                                return 'Invalid value for maximum video bitrate.'
                            ffmpeg_args.vrate = values[1]
                            break
                        case 'CRF':
                            values[1] = parseInt(values[1])
                            if (
                                values[1] !== values[1] ||
                                values[1] < 0 ||
                                values[1] > 51
                            )
                                return 'Invalid value for CRF.'
                            ffmpeg_args.crf = values[1]
                            break
                        case 'ARATE':
                        case 'A-RATE':
                        case 'ABITRATE':
                        case 'A-BITRATE':
                        case 'B:A':
                            values[1] = parseInt(values[1])
                            if (
                                values[1] !== values[1] ||
                                (values[1] < 8 && values[1] !== 0)
                            )
                                return 'Invalid value for audio bitrate.'
                            ffmpeg_args.arate = values[1]
                            break
                        case 'C':
                        case 'COL':
                        case 'COLS':
                        case 'COLOR':
                        case 'COLORS':
                        case 'COLOUR':
                        case 'COLOURS':
                            ghost_colours = values[1]
                                .split(',')
                                .map(rgbcolor)
                                .filter((c) => c.ok)
                            break
                        case "SYNC":
                            ghost_sync_animation = values[1]
                    }
                }
            }

            let pos = EncodeTAS(
                bot, m64_url, msg.channel, msg.author, st_url,
                ghost_urls, ghost_colours, ghosts_transparent, ghost_sync_animation,
                use_lua, ffmpeg_args, ghost_movies, warnings
            )

            const num_recordings = Math.min(
                ghost_movies.length,
                Math.max(MAX_GHOSTS - ghost_urls.length, 0)
            )
            if (num_recordings > 0 && pos - num_recordings > 1) {
                return `Queue position ${pos - num_recordings}. Generating ${num_recordings} ghost${num_recordings === 1 ? '' : 's'} before encoding.`
            }

            if (pos - num_recordings === 1) {
                return //'Queue position 1: your encode is processing...'
            } else if (EncodingQueue.length === 2) {
                return 'Queue position 2. Your encode will be processed next.'
            }

            return `Queue position ${pos}. Your encode will be processed soon.`
        },
    },

    getghost: {
        name: 'GetGhost',
        aliases: [],
        short_descrip: 'Generate ghost data',
        full_descrip:
            'Usage: \`$getghost <m64> <st/savestate>\`\nReturns a tas.ghost file that can be used with the Ghost hack while playing back TASes.',
        hidden: true,
        function: function (bot, msg, args) {
            let m64s = parse_urls('.m64', msg, args)
            let sts = parse_urls(['.st', '.savestate'], msg, args)

            if (m64s.length == 0 || sts.length == 0) {
                return `Missing/Invalid Arguments: \`$getghost <m64> <st/savestate>\` both an m64 and savestate are required.`
            }

            const LUAPATH = process.cwd() + '\\TimingLua\\'
            const mupen_args = [
                '-m64',
                `${process.cwd() + save.getSavePath().substring(1)}/tas.m64`,
                '--close-on-movie-end',
                ['lua', ...LUA_TIMEOUT_PATH, LUAPATH + 'RecordGhost.lua'],
            ]

            let queue_position = QueueAdd(
                bot,
                m64s[0],
                sts[0],
                mupen_args,
                () => {
                    if (fs.existsSync(LUAPATH + 'tmp.ghost'))
                        fs.unlinkSync(LUAPATH + 'tmp.ghost')
                },
                async (TLE, MISMATCH_SETTINGS, start_time, m64) => {
                    let result = ''
                    if (TLE) {
                        result = `Error: Your TAS exceeded the time limit. Ghost data cannot be generated. <@${msg.author.id}>`
                    } else if (MISMATCH_SETTINGS) {
                        result = `Error: Your TAS cannot be played back. Please ensure it has only 1 controller with rumblepak disabled. <@${msg.author.id}>`
                    } else if (fs.existsSync(LUAPATH + 'error.txt')) {
                        result =
                            fs.readFileSync(LUAPATH + 'error.txt').toString() +
                            '\nGhost data cannot be generated. <@${msg.author.id}>'
                        fs.unlinkSync(LUAPATH + 'error.txt')
                    } else if (!fs.existsSync(LUAPATH + 'tmp.ghost')) {
                        result = `Error: something went wrong, could not produce ghost data (ghost file doesn't exist?). <@${msg.author.id}>`
                    } else {
                        // success

                        let filename = m64s[0].split('/')
                        filename = filename[filename.length - 1].split('?')[0]
                        filename = filename.substring(0, filename.length - 4)

                        const elapsed_seconds = Math.max(
                            Number.EPSILON,
                            Number(process.hrtime.bigint() - start_time) /
                                1_000_000_000
                        )
                        const length_samples = littleEndianToInt(
                            m64.subarray(0x18, 0x18 + 4)
                        )
                        const effective_fps = length_samples / elapsed_seconds

                        await bot.createMessage(
                            msg.channel.id,
                            `Here's your ghost <@${msg.author.id}> (took ${elapsed_seconds.toFixed(2)}s at roughly ${effective_fps.toFixed(0)} FPS)`,
                            {
                                file: fs.readFileSync(LUAPATH + 'tmp.ghost'),
                                name: filename + '.ghost',
                            }
                        )
                        fs.unlinkSync(LUAPATH + 'tmp.ghost')
                        return
                    }
                    await bot
                        .createMessage(msg.channel.id, result)
                        .catch(console.error)
                },
                msg.channel.id,
                msg.author.id,
                2 * 60 * 30 + 30 * 30 // 2.5 min
            )
            return `Generating ghost data. Position in queue: ${queue_position}`
        },
    },

    listcrc: {
        name: 'ListCRC',
        aliases: [],
        short_descrip: 'See recognized games',
        full_descrip:
            'Usage: \`$listcrc <rom name>\`\nShows a list of ROMs supported by the `$encode` command similar to the specified one. If there is a game that you would like added to this list, please contact the owner of this bot',
        hidden: true,
        function: function (bot, msg, args) {
            if (args.length == 0) {
                return 'Missing Argument: `$listcrc <rom name>`'
            }

            const query = args.join(' ')

            const similarResult = roms.getNameCRCPairsSimilarTo(
                KNOWN_CRC,
                query,
                20
            )

            let result = 'CRC: ROM Name\n'

            result += '```\n'
            similarResult.elements.forEach((pair) => {
                const formattedCRC = roms.formatCRC(Number(pair.crc))
                const filename = pair.name
                result += `${formattedCRC}: ${filename}\n`
            })
            if(similarResult.count > similarResult.elements.length) {
                result += `...and ${similarResult.count - similarResult.elements.length} more results\n`
            }
            result += '```'

            return result
        },
    },

    load: function () {
        var data = save.readObject('m64.json')
        MUPEN_PATH = data.MupenPath
        GAME_PATH = data.GamePath
        MUPEN_USES_FFMPEG = data.MupenUsesFFmpeg
        // We construct the lua script array from the (optional) hardcoded InputLuaPath and TimeoutLuaPath, and append the optional LuaPaths array from json to it
        LUA_SCRIPTS = []
        if (data.InputLuaPath && data.InputLuaPath.length > 0) {
            LUA_SCRIPTS.push(data.InputLuaPath)
        }
        LUA_TIMEOUT_PATH = []
        if (data.TimeoutLuaPath && data.TimeoutLuaPath.length > 0) {
            LUA_SCRIPTS.push(data.TimeoutLuaPath)
            LUA_TIMEOUT_PATH = [data.TimeoutLuaPath]
        }
        if (data.LuaPaths && data.LuaPaths.length > 0) {
            LUA_SCRIPTS.push(data.LuaPaths)
        }

        KNOWN_CRC = roms.getKnownCRCsFromROMsInDirectory(data.GamePath)
    },

    lua_scripts: () => LUA_SCRIPTS,
    lua_timeout_scripts: () => LUA_TIMEOUT_PATH,

    Process: QueueAdd,
}
