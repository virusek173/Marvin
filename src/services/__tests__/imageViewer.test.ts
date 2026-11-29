import { buildImageTools, fillImageDescriptions, cleanDescription, MAX_VIEWS_PER_QUESTION, ImageViewContext } from "../imageViewer";
import { parseImageView } from "../openai";

const att = (over: Record<string, unknown> = {}) => ({
    name: "image.png", contentType: "image/png", size: 1000, url: "https://cdn.discordapp.com/attachments/1/2/image.png?ex=abc", ...over,
});
const msg = (...atts: any[]) => ({ attachments: new Map(atts.map((a, i) => [String(i), a])) });

const setup = (over: Partial<ImageViewContext> = {}) => {
    const stored: any[] = [];
    const look = jest.fn(async (_img: Buffer, _type: string, question: string) => ({ description: "Statyw [na] aparat\nna stole.", answer: question ? "To statyw." : "" }));
    const download = jest.fn(async () => Buffer.from("x"));
    const ctx: ImageViewContext = {
        locate: id => (id === "123456" ? { channelId: "9", attachmentsText: "[Obraz: nieopisany, plik image.png]" } : null),
        fetchMessage: async () => msg(att()),
        look,
        download,
        store: (...args) => { stored.push(args); },
        ...over,
    };
    const [tool] = buildImageTools(ctx);
    return { run: tool.run, look, download, stored };
};

describe("view_image", () => {
    it("looks at the image with the question and saves the description into the archive", async () => {
        const { run, look, stored } = setup();
        const result: any = await run({ message_id: "123456", question: "co to?" });
        expect(look).toHaveBeenCalledWith(expect.any(Buffer), "image/png", "co to?");
        expect(result.images).toEqual([{ file: "image.png", description: "Statyw na aparat na stole.", answer: "To statyw." }]);
        expect(stored).toEqual([["123456", "[Obraz: nieopisany, plik image.png]", "[Obraz: Statyw na aparat na stole.]"]]);
    });

    it("refuses unknown/hidden messages, bad ids and messages without images", async () => {
        expect(await setup().run({ message_id: "999999" })).toHaveProperty("error");
        expect(await setup().run({ message_id: "abc" })).toHaveProperty("error");
        expect(await setup({ fetchMessage: async () => msg({ name: "a.txt", contentType: "text/plain" }) }).run({ message_id: "123456" })).toHaveProperty("error");
    });

    it("reports a deleted message", async () => {
        const { run } = setup({ fetchMessage: async () => { throw Object.assign(new Error("Unknown Message"), { code: 10008 }); } });
        expect((await run({ message_id: "123456" }) as any).error).toMatch(/usunięta/);
    });

    it("only downloads from the Discord CDN and skips unsupported or huge files", async () => {
        const { run, download, stored } = setup({
            fetchMessage: async () => msg(att({ url: "https://evil.example/x.png" }), att({ contentType: "image/svg+xml" }), att({ size: 50 * 1024 * 1024 })),
        });
        const result: any = await run({ message_id: "123456" });
        expect(download).not.toHaveBeenCalled();
        expect(result.error).toBeDefined();
        expect(stored).toEqual([]);
    });

    it("limits views per question", async () => {
        const { run } = setup();
        for (let i = 0; i < MAX_VIEWS_PER_QUESTION; i++) expect(await run({ message_id: "123456" })).not.toHaveProperty("error");
        expect((await run({ message_id: "123456" }) as any).error).toMatch(/Limit/);
    });

    it("does not store when the image failed", async () => {
        const { run, stored } = setup({ look: async () => { throw new Error("api"); } });
        expect(await run({ message_id: "123456" })).toHaveProperty("error");
        expect(stored).toEqual([]);
    });
});

describe("image description helpers", () => {
    it("fills markers in order and only when the counts match", () => {
        expect(fillImageDescriptions("tekst [Obraz 1: nieopisany, plik a.png] [Obraz 2: nieopisany, plik b.jpg]", ["kot", "pies"]))
            .toBe("tekst [Obraz 1: kot] [Obraz 2: pies]");
        expect(fillImageDescriptions("[Obraz: nieopisany, plik a.png]", ["a", "b"])).toBeNull();
        expect(fillImageDescriptions("[Obraz: już opisany]", ["a"])).toBeNull();
    });

    it("cleans descriptions to one bracket-free line", () => {
        expect(cleanDescription(" a [b]\n c ")).toBe("a b c");
        expect(cleanDescription("x".repeat(500))).toHaveLength(400);
    });

    it("parses the OPIS/ODPOWIEDŹ reply", () => {
        expect(parseImageView("OPIS: Statyw.\nODPOWIEDŹ: To statyw do aparatu.")).toEqual({ description: "Statyw.", answer: "To statyw do aparatu." });
        expect(parseImageView("OPIS: Kot.\nODPOWIEDŹ: -")).toEqual({ description: "Kot.", answer: "" });
        expect(parseImageView("Po prostu kot.")).toEqual({ description: "Po prostu kot.", answer: "" });
    });
});
