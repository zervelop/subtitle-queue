import unittest

from worker import post_process, validate_post_processing


def srt(*cues):
    return ("\n\n".join(f"{i}\n00:00:{start} --> 00:00:{end}\n{text}"
                       for i, (start, end, text) in enumerate(cues, 1)) + "\n").encode()


class PostProcessingTests(unittest.TestCase):
    def test_disabled_preserves_exact_bytes(self):
        raw = b"\xef\xbb\xbf1\r\n00:00:00,000 --> 00:00:00,100\r\nlow\r\n"
        self.assertEqual(post_process(raw, {}, 500), raw)

    def test_text_cleanup_and_numbering(self):
        raw = srt(("00,000","00,100","[Music]"), ("01,000","01,100","hello"),
                  ("01,150","01,250","hello"), ("03,000","03,100","مرحبا؟"))
        result = post_process(raw, {"remove_non_speech":True,"remove_repeated":True,
                                   "fix_casing":True,"add_periods":True}, 5000)
        self.assertEqual(result, srt(("01,000","01,100","Hello."),("03,000","03,100","مرحبا؟")))

    def test_extension_respects_next_cue_and_end_of_audio(self):
        raw=srt(("00,000","00,200","A."),("00,800","01,000","B."))
        result=post_process(raw,{"fix_short_duration":True,"min_duration_ms":2000,"gap_ms":30},1200)
        self.assertEqual(result,srt(("00,000","00,770","A."),("00,800","01,200","B.")))

    def test_split_before_duration_and_preserves_words(self):
        phrase="one two three four five six seven eight nine ten eleven twelve thirteen fourteen"
        raw=srt(("00,000","05,000",phrase))
        result=post_process(raw,{"split_long":True,"max_chars":20,"fix_short_duration":True,"min_duration_ms":1500},5000)
        blocks=result.decode().strip().split("\n\n")
        self.assertGreater(len(blocks),1)
        lines=[line for block in blocks for line in block.splitlines()[2:]]
        self.assertTrue(all(len(line)<=20 for line in lines))
        self.assertEqual(" ".join(lines),phrase)
        self.assertTrue(blocks[-1].splitlines()[1].endswith("00:00:05,000"))

    def test_only_plain_cues_merge(self):
        raw=srt(("00,000","00,300","on the"),("00,400","00,800","way home."),
                ("00,900","01,300","- hi"),("01,400","01,800","- welcome"),
                ("02,000","02,300","<u>hi</u> there"))
        result=post_process(raw,{"merge_short":True,"split_long":True,"fix_casing":True},3000)
        self.assertEqual(result,srt(("00,000","00,800","On the way home."),("00,900","01,300","- hi"),
                                  ("01,400","01,800","- welcome"),("02,000","02,300","<u>hi</u> there")))

    def test_does_not_destroy_all_cues(self):
        raw=srt(("00,000","00,300","[Music]"))
        self.assertEqual(post_process(raw,{"remove_non_speech":True},1000),raw)

    def test_invalid_option_types(self):
        for settings in ({"fix_casing":False},{"max_chars":20},{"split_long":True,"max_chars":True},
                         {"paths":"x"},{"fix_short_duration":True,"min_duration_ms":8000}):
            with self.subTest(settings=settings), self.assertRaises(ValueError):
                validate_post_processing(settings)

    def test_worker_uploads_cleaned_output_not_engine_output(self):
        from io import BytesIO
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from unittest.mock import patch
        import wave
        import worker

        class Body(BytesIO):
            headers={"X-Media-Extension":"wav"}

        class Client:
            finished=None
            def req(self,path,**kwargs):
                if path.endswith("/input"):
                    return Body(b"mock media")
                if path.endswith("/complete"):
                    self.finished=kwargs["data"]
                    return Body()
                raise AssertionError(path)

        def normalize(_ffmpeg,_source,dest,_abort,_track):
            with wave.open(str(dest),"wb") as wav:
                wav.setparams((1,2,16000,0,"NONE","not compressed"))
                wav.writeframes(bytes(32000))

        with TemporaryDirectory() as td, patch.object(worker,"normalize",side_effect=normalize), \
            patch.object(worker,"transcribe",return_value=srt(("00,000","00,200","hello"))):
            client=Client()
            worker.process(client,dict(id="a"*32,language="en",model="large-v3",lease="b"*32,
                                      postProcessing={"fix_casing":True,"add_periods":True,"fix_short_duration":True}),
                           None,None,Path(td),None)
            self.assertEqual(client.finished,srt(("00,000","01,000","Hello.")))
            self.assertEqual(list(Path(td).iterdir()),[])
